---
title: transforms
description: Reference for inline and reusable transform shapes
sidebar:
  order: 4
ai:
  kind: reference
  id: transforms
  aliases: [tapstate transforms, pipeline filter, pipeline javascript, map fields, aggregate, rollup, soft delete]
---

The v1 grammar defines eight transform bodies. Declare a transform inline in
`pipeline.transforms` or as a reusable `kind: transform` resource.

An inline step adds `id` and `from`:

```yaml
transforms:
  - id: active-orders
    from: [orders]
    type: filter
    expr: "op == 'd' ? before.status == 'active' : after.status == 'active'"
```

A reusable definition contains only pure logic:

```yaml title="transform/public-order-shape.tap.yml"
version: tapstate/v1
kind: transform
id: public-order-shape
type: map
fields:
  customer_name: $customer
  internal_note: false
```

Reference it from a pipeline:

```yaml
transforms:
  - id: public-shape
    from: [orders]
    use: public-order-shape
```

Set optional `execution` on the inline step or the step containing `use`,
not on the reusable Transform definition. Transforms default to parallelism
`1`. See [Node execution](/docs/reference/pipeline#node-execution).

## Runtime status

| Type | Schema | Runtime |
|---|---|---|
| `filter` | Accepted | Wired |
| `map` | Accepted | Wired |
| `js` | Accepted | Wired |
| `union` | Accepted | Wired |
| `unwind` | Accepted | Wired |
| `nest` | Accepted | Wired |
| `aggregate` | Accepted | Wired |
| `join` | Accepted | Wired (Preview) |

## `filter`

```yaml
- id: active-only
  from: [orders]
  type: filter
  expr: "op == 'd' ? before.status == 'active' : after.status == 'active'"
```

`expr` is a CEL boolean expression. Expressions that read `after.<field>` or
`before.<field>` require a discovered schema for every source that can reach the
step. Apply each source connection first, run `discover-schema <source-id>`,
then apply the pipeline. Offline validation compiles supported expressions but
does not evaluate them against connector records.

### Maintain a filtered result

Matching snapshot rows and inserts pass through. A matching update also passes
through. If an update stops matching, tapstate evaluates its earlier row as
`after`; if that row matched, it emits a delete for the earlier key. If neither
image matches, the update produces no row event.

Compare source and target rows across the full match → nonmatch → match cycle
on a test target before relying on a filtered maintained result.

Source deletes are evaluated with the removed row in `before` and an empty
`after`. The expression above handles both source deletes and updates. Explicit
operation predicates still apply: `op != 'd'` suppresses source deletes, and
`op == 'r'` admits only snapshot reads. DDL events bypass the filter.

Updates and deletes need the earlier fields read by the predicate. Configure
full before images in the source. For PostgreSQL, for example:

```sql
ALTER TABLE shipments REPLICA IDENTITY FULL;
```

A missing field needed during evaluation fails with `TS0450001`; the filter does
not query the source for the old row. Check both entry into and removal from the
filtered result when validating CDC.

### Temporal comparisons, decimals, and clock helpers

`filter` and `map` expressions support:

- **Same-type temporal ordering**: `<`, `<=`, `>`, and `>=` work on `DATE`,
  `DATETIME`, and `TIME` values of the same type. Mixed temporal types and
  arithmetic on temporal columns are rejected; comparing a `null` value fails
  with `TS0450001`.
- **Exact decimal comparisons**: `DECIMAL` values are compared without floating-point rounding.
- **Stale-update guards**: Compare `after` and `before` to ignore older updates, for example:
  ```yaml
  expr: "op != 'u' || (after != before && after.updated_at >= before.updated_at)"
  ```
- **Clock and calendar helpers**: `now()`, `today(zone)`, `date.addDays(n)`,
  `date.addMonths(n)`, `date.addYears(n)`, and `datetime.toDate(zone)`. Pass an
  IANA time zone ID (such as `'UTC'` or `'America/New_York'`) or a fixed UTC
  offset; zone abbreviations such as `'PST'` are rejected.

Clock helpers evaluate when each row arrives and are not re-evaluated as wall-clock
time advances. Clock helpers are not supported in `nest` rollups or `aggregate`.

## `map`

```yaml
- id: shape-order
  from: [active-only]
  type: map
  fields:
    customer_name: $customer
    internal_note: false
    source_system: tapstate
    label: "=after.customer + ' <' + src + '>'"
```

Each field rule can rename a field (`$old_name`), drop it (`false`), set a
literal value, or compute a value with an `=<CEL>` expression. Fields not listed
pass through. `fields` is required unless `soft_delete` is set.

A computed rule that reads `after.<field>` or `before.<field>` uses the same
discovered-schema type gate as `filter`. Columns whose types cannot be mapped to
CEL without loss can still pass through unchanged, but cannot participate in a
computed expression. See [Troubleshooting](/docs/guides/troubleshooting#row-expression-schema-and-type-errors)
for diagnostic codes.

### Soft deletes

In **Pipeline builder**, the **Map** step includes a **Keep deleted rows** toggle (`soft_delete`, defaulting to column `is_deleted`) so you do not have to hand-edit YAML to retain delete markers.

Set `soft_delete` to convert upstream delete events into updates flagged with a
boolean column:

```yaml
- id: keep-deleted-orders
  from: [orders]
  type: map
  soft_delete: is_deleted
```

- Upstream deletes become updates carrying the before image carried by the
  delete event with `is_deleted: true`. When a source emits key-only deletes,
  the output update contains only the identifying key columns and the delete
  marker.
- Snapshot reads, inserts, and updates carry `is_deleted: false`.
- Do not also declare the `soft_delete` column inside `fields`.
- When a `map` step with `soft_delete` feeds a `nest` step, configure the
  upstream source to supply full before images.
- A fresh snapshot cannot mark rows deleted before the snapshot ran, and
  soft-deleted rows are not aged out automatically.

### Decimal columns and null values

A direct column expression such as `moved: "=after.amount"` preserves the
source decimal's precision and scale. This also applies to direct `before`
column references and `$amount` renames. Computed decimal results, such as a
conditional between decimal columns, have no declared precision or scale and
are rejected during validation. Keep an exact decimal as a direct column
reference instead of computing a new decimal value.

Outer joins can supply null dimension values. Handle null explicitly in
expressions; an operation that cannot accept null fails with `TS0450001`.

## `js`

During authoring and validation, server-side static AST analysis inspects JavaScript transforms to infer output columns and source-key availability without executing user code—supporting local variables, nested property reads, destructuring, object spread, helper functions, and conditionals.

```yaml
- id: normalize-order
  from: [orders]
  type: js
  script: |
    function process(record, ctx) {
      if (record.after) {
        record.after.processed = true;
      }
      return record;
    }
```

The runtime uses GraalVM JavaScript and sends every event through the step,
including DDL and data change events (unlike `filter` and `map`, which evaluate
only row data). Connector value-provenance metadata is preserved across
unmutated field slots; writing a new value to a slot discards that slot's
source provenance. Test scripts with representative insert, update, delete, and
non-row events.

### Reshape assembled nest documents

A `js` step can run downstream of `nest`:

- `record.after` holds the complete assembled document, or `null` on a root delete.
- Empty embedded arrays can be omitted from the document, so guard array reads
  (for example, `const items = doc.items || [];`).

### Decimal values in JavaScript

JavaScript reads decimal columns as IEEE-754 double-precision numbers, so
arithmetic and comparisons can round values. An untouched field retains its
original exact value and type metadata; assigning or copying a number uses
JavaScript numeric precision.

Reading a decimal that overflows to infinity or underflows from nonzero to zero
fails with `TS0450003`. Keep exact decimal values unchanged when you do not need
to calculate with them in JavaScript.

## `union`

```yaml
- id: all-orders
  from: [online-orders, store-orders]
  type: union
```

`union` merges multiple upstream streams into one stream.

## `unwind`

Expand an array into one output row per element. Each output keeps the parent's
fields and replaces the array with the selected element. Use an upsert target
so updates and deletes can change the rows produced by an earlier expansion.

```yaml
- id: order_lines
  from: [orders]
  type: unwind
  path: items
  element_key: sku
  include_array_index: item_no
  element_type: json
```

For `{id: 10, items: [{sku: "a"}, {sku: "b"}]}`, the logical output is:

```json
{"id": 10, "items": {"sku": "a"}, "sku": "a", "item_no": 0}
{"id": 10, "items": {"sku": "b"}, "sku": "b", "item_no": 1}
```

The element key is copied to a top-level column. The complete output key is
`(id, sku)` in this example. If both locator options are present, `element_key`
supplies identity and the index records order. For scalar elements, omit
`element_key` and use `include_array_index`; the key becomes `(id, item_no)`.
At least one locator is required. Output order is not guaranteed.

| Field | Default | Meaning |
|---|---|---|
| `path` | Required | One top-level array field; dotted paths, wildcards, and recursive expansion are not supported. |
| `element_key` | — | Field inside each element used as its identity; also adds that top-level column. |
| `include_array_index` | — | Name of a generated zero-based ordinal column; supplies identity when `element_key` is absent. |
| `preserve_null_and_empty_arrays` | `false` | Retain one row for a null, missing, or empty array when `true`; its locator is null. |
| `source_id_field` | `_unwind_source_id` | Name for the preserved parent identity when a destination requires automatic identity separation. Adds no field when separation is unnecessary. |
| `element_type` | — | Declared output-column type, such as `json`; when omitted, the type is unknown and target handling is connector-dependent. This setting does not convert values. |

A non-array value is one element. A JSON string is still a string; decode it
before expansion if it should become an array. A second unwind extends the
previous expansion's key with its own locator. Generated column names must not
collide with parent columns, the array path, or each other.

### Target identity and existing data

The complete logical key identifies a child. A target can also enforce a
separate unique identity: MongoDB `_id`, for example, cannot be reused for every
child of one parent. When the destination can generate its own identity and
reliably match the complete expanded key, tapstate preserves the parent's
identity under `source_id_field` and omits the physical identity from writes.

For a qualifying MongoDB target, a logical row
`{"_id":"order-1","items":"a","item_no":0}` is written as
`{"_unwind_source_id":"order-1","items":"a","item_no":0}`. MongoDB generates
`_id`; matching uses `(_unwind_source_id, item_no)` for updates, deletes, and
replay. The original value and type are preserved. Compatible composite-key
targets keep their fields unchanged.

Automatic separation requires all of the following:

- The repeated parent identity conflicts with a target identity the database
  can generate independently.
- The preserved field does not overwrite an existing field.
- A complete unique matching index exists or can be prepared for a new or
  empty target, or a target explicitly configured to clear on full load.
- Other unique constraints remain compatible with the expanded rows.
- Exact target metadata and the required matching reads are available.

MongoDB checks query index declarations through the connector and still need
permission to read matching records. They evaluate the fields of declared
unique or primary indexes; MongoDB-specific partial filters, sparse behavior,
and collation are not evaluated. Review those options separately. Failed or
malformed metadata queries block start with `TS0060003`. A populated target
without the required matching index needs an explicit migration or a new
destination.

For MongoDB automatic matching, use stable scalar keys: strings, booleans,
signed 64-bit integers, ObjectIds, binary values with their subtype, or dates
with millisecond precision. Null, missing, array, object, floating-point,
decimal, and sub-millisecond date keys are refused. Existing matching records
with incompatible BSON key types also block the batch before writes. An
ObjectId and its hexadecimal string represent the same logical key; changing
only that BSON representation during CDC is refused for replay safety.

An existing PostgreSQL or MySQL table can qualify when it has an independently
generated identity, the preserved field, and a complete unique matching key.
Automatic relational matching requires signed BIGINT columns and signed 64-bit
integer values for every matching component. String coercion, decimal rounding,
unknown widths, and unverified collation semantics are refused. Tapstate does
not add missing columns or remove business constraints.

Use a nonblank, top-level `source_id_field` name without dots, a leading `$`, or
a NUL character. An omitted name inherits an earlier unwind's effective choice;
an explicit name overrides it downstream. Streams requiring separation at the
same destination must agree on the preserved field and complete key. Independent
or compatible destinations can keep different settings.

Changing this field does not migrate existing rows or indexes. Use a new target
or explicitly migrate and validate the data before changing a populated target.
See [target identity previews](/docs/guides/build-a-pipeline#inspect-unwind-target-identity).

### Changes and before images

Snapshot rows and inserts expand the current image. Deletes expand the previous
image. Updates delete expanded write keys that disappeared and write current
rows, including when a parent key changes or an indexed element is removed.

The source must provide a complete previous image, including every parent key
and at least one non-key field. Missing, empty, or key-only images fail with
`TS0450007`. Configure full MySQL binlog row images or MongoDB collection
pre-images as appropriate. On newly created eligible CDC sources (such as
MongoDB 6.0+ where collection pre-images are confirmed), tapstate defaults
`preImage: true`. If a pipeline requires pre-images on a retained shared capture
created without them, startup fails with `TS0480046`; follow the
[coordinated shared-capture recovery sequence](/docs/self-hosted/troubleshooting#shared-capture-missing-pre-images-ts0480046).

Choose element keys unique within each parent. Duplicate keys emit warning
`TS0450008`, and the destination can retain only the last row for that key.
With automatic identity separation, `preserve_null_and_empty_arrays: true`
cannot supply the required non-null locator for a retained empty row.

An append destination is rejected with `TS0010025`. Neither one-time expansion
into append nor automatic existing-data migration is supported. A following
`map` can rename key columns, but must retain their identity and values in both
current and previous images.

## `nest`

```yaml
- id: customer-documents
  from:
    customers: customers
    orders: orders
    tiers: customer_tiers
  type: nest
  primary_key: customer_id
  root:
    from: customers
    key: [customer_id]
    mode: upsert
    trackKeyChanges: true
    embed:
      - from: orders
        on:
          customer_id: customer_id
        as: array
        path: orders
        arrayKey: [order_id]
        trackKeyChanges: true
      - from: tiers
        on:
          tier_id: tier_id
        as: object
        path: tier
        key: [tier_id]
```

`nest` assembles related streams into documents and keeps them updated as source
records change. Its aliases can refer to tables from different pipeline sources,
such as a MySQL root table and a PostgreSQL child table. When applying or republishing a Nest whose `root.mode` is not `append`, the server writes `trackKeyChanges: true` for any `array` or `rollup` embed that omits the field (set `trackKeyChanges: false` to opt out); `root`, `object`, and `flat` remain explicit opt-in, and `root.mode: append` rejects key-change tracking (`TS0490012`). Set `trackKeyChanges: true` on the root to move a whole document
when its root key changes. Set it on a child to move embedded data when its array
key, parent key, or child-pointer key changes. Both forms require the source
connector to provide a before image.

### Embed configuration and pointed-at relationships

Each `embed` block attaches an auxiliary stream to the document:

- `key`: An array of strings (`string[]`) that explicitly identifies a row in
  the embedded stream. When omitted, `nest` defaults to the stream's declared
  primary key. If the stream has no primary key and no unique index, `nest`
  rejects it with `TS0490007`; if it has multiple candidate unique indexes,
  `nest` rejects it with `TS0490008`.
- **Relationship direction and extra equality predicates (`on`)**: `nest`
  infers join direction from `on` by checking which side covers its resolved
  identity key: when `on` covers the parent's key (taking precedence if both
  sides match), it gathers child rows under the parent; when `on` covers the
  child's key instead, it forms a *pointed-at* lookup (parent points to a shared
  child row). If `on` covers neither key when keys are known, validation rejects
  the pipeline with `TS0490002`.
  - Without `orOn`, `on` may include extra column-equality pairs alongside a
    complete parent or child key (for example, matching a child `specialty`
    column to a parent `last_specialty` column in addition to the parent key).
    `nest` uses the identity key for routing or lookup and evaluates the extra
    pairs dynamically as equality filters (`child.col == parent.col`) whenever
    the document or rollup renders, using SQL null semantics (`null` never
    matches `null`).
  - In gathering embeds, all child rows for that parent key remain in state (and
    count toward fanout limits), so updating the parent's filter column switches
    matching children and recomputes rollups immediately without re-reading the
    source. In pointed-at embeds, an unmatched extra predicate behaves like an
    absent reference.
- **Pointed-at row lifecycle**:
  - **Shared storage**: A row referenced by multiple parent documents is stored
    once in state and shared across them.
  - **Unblocking arrival**: Documents waiting for a referenced row do not block;
    they emit without the embedded slice and update once the referenced row arrives.
  - **Deletion**: When a referenced row is deleted, it is removed from all
    documents pointing to it.
  - **Repointing**: Updating a parent's pointer unbinds the old referenced row
    and attaches the new one. Removing the reference record requires knowing where
    it previously pointed, so the source connector must provide before images. If
    the source cannot emit before images or is configured with `before_image: none`,
    the update fails with `TS0490027`.

### Flat embeds

Use `as: flat` when one related row should contribute fields directly to the
parent, without an object or array wrapper:

```yaml
- from: invoice
  on: { invoice_order_id: id }
  as: flat
  key: [invoice_row_id]
```

For example, parent `{ "id": 1 }` and child
`{ "invoice_row_id": 7, "invoice_order_id": 1, "total": 10 }` produce
`{ "id": 1, "invoice_row_id": 7, "invoice_order_id": 1, "total": 10 }`.
A later `map` step can drop the internal invoice keys.

- Omit `path`, `arrayKey`, and `rollup` for a flat embed.
- Use stable, distinct `from` aliases when multiple flat embeds read the same stream.
- One-to-one and many-to-one relationships are supported. A second live child
  matching the same parent stops the run with `TS0490014`.
  Use `as: array` for one-to-many relationships.
- Fields must not collide with the parent, sibling fields, or nested paths.
  A collision returns `TS0490005`; declaration order does not choose a winner.
  Rename or drop conflicting fields upstream while preserving the keys needed by Nest.

Removed child fields are removed from the output on update or delete. That
field history is durable, including across a server restart.

### Rollup fields

Add a `rollup` map on `as: array` (keeps both the array and summary fields on the
parent) or `as: rollup` (writes only the summary fields onto the parent without
materializing the child array):

```yaml
- from: orders
  on: { customer_id: customer_id }
  as: rollup
  arrayKey: [order_id]
  rollup:
    order_count:
      count: true
    paid_total:
      sum: $amount
      filter: "=after.status == 'paid'"
      type: decimal
      default: 0
    latest_status:
      last:
        value: $status
        by: [$created_at, $order_id]
```

- For `as: rollup`, omit `path`, declare at least one rollup field, and set
  `arrayKey` when the child stream has no primary key. Switching an embed
  between `as: array` and `as: rollup` requires rebuilding pipeline state.
- Supported functions (declare exactly one per field):
  - `count`: `true` counts every matching element; an expression counts non-null values.
  - `count_distinct`: counts distinct non-null values of an expression.
  - `sum`, `avg`, `min`, `max`: aggregate a `$column` or `=expression`.
  - `first` / `last`: `{ value: <$col or =expr>, by: <ordering or list of orderings> }`. Elements with a `null` ordering value are excluded.
- Optional modifiers: `filter` (per-field CEL predicate), `type` (`int64`,
  `decimal`, or `double`), and `default` (rendered when no element contributes).
- Integer and decimal math stays exact (`int64` or `decimal(38, s)`). `avg`
  rounds half-even. `type: int64` and `type: decimal` reject conversions that
  would round, truncate, or overflow; explicit `type: double` uses
  floating-point conversion and can round large integers or high-precision
  decimals.
- When a pointed-at reference is absent, its rollup yields `null` rather than
  `default` unless you guard with `has(after.<ref>)`.
- Every child update recomputes the level and rewrites the parent document.
  Levels whose estimated rollup state exceeds about 1 MB per document trigger
  warning `TS0460003`. Use [`aggregate`](#aggregate) when summaries span large
  or unbounded groups outside one document.
- Unless `root.mode` is `append`, applying or republishing a Nest writes
  `trackKeyChanges: true` on `as: rollup` (and `as: array`) embeds when omitted,
  so a child row that changes parent or array key leaves its old parent's rollup
  and updates the new parent's rollup (requiring source before-images; set
  `trackKeyChanges: false` if keys are immutable).
- Data validation does not check rollup fields.

#### Exclude MySQL zero datetimes from a rollup field

When a MySQL source delivers `0000-00-00 00:00:00` as text and you want to omit
it from one temporal rollup without dropping the row from sibling counts or
sums, scope `filter` to that field:

```yaml
rollup:
  bet_count: { count: true }
  total_amount: { sum: $amount }
  last_game:
    last: { value: $game, by: $placed_at }
    filter: "=has(after.placed_at) && dyn(after.placed_at) != '0000-00-00 00:00:00'"
```

Rows excluded by this predicate still contribute to `bet_count` and
`total_amount`, emit no zero-date warning for `last_game`, and become eligible
if a later update supplies a valid datetime. Existing target documents keep
their previous values until re-rendered or rebuilt; if a pipeline failed before
the rule change, apply the updated definition and follow
[Start a fresh run after a failure](/docs/guides/apply-and-run#start-a-fresh-run-after-a-failure).

### Fallback matching with `orOn`

A pointed-at (many-to-one) embed can declare `orOn` as an ordered list of
fallback join conditions evaluated after `on`:

```yaml
- from: locations
  on: { code: location_code }
  orOn:
    - { hub_id: fallback_hub_id }
  as: object
  path: location
  key: [location_id]
```

- Tapstate tries `on`, then each entry in `orOn` in order, and embeds the first
  live matching row.
- Every alternative must match a shared referenced row. An `orOn` entry that
  matches the parent's key is rejected with `TS0490028`.
- Data validation does not check `orOn` embeds.

### Combine multiple tables into one array

To collect rows from several tables into one embedded array, tag each stream
upstream (for example with `map` setting `shard: "=src"`), merge them with
`union`, and include both the tag and row ID in `arrayKey` so elements from
different tables keep distinct identities (missing identity fails with
`TS0490007`).

### Durable state placement

Set `state.database` on the Nest step to select its state database on the
existing MongoDB connection in a self-hosted deployment. The default is the deployment's
`tapstate.store.mongo.operator-state-database` (`tapstate_nest` when unset).
See [Move Nest state](/docs/guides/move-nest-state) before changing an existing
Nest's placement.

Cloud manages the internal database names and rejects authored `state` blocks
with `TS0210022`; do not set `state.database` in Cloud pipelines.

Nest can run with `snapshot_only`; this mode does not provide a CDC resume
position and can reread the source after restart.

### Nest diagnostics

The server checks Nest topology and key rules (`TS0490001`–`TS0490009`,
`TS0490012`, `TS0490028`, `TS0490029`) during `apply`, `draft:preview`, and
`draft:publish` when schemas are discovered, and the engine enforces runtime
bounds during execution:

- `TS0460003`: Estimated rollup state exceeds the per-document sizing budget. Narrow the level upstream or use `aggregate`.
- `TS0490001`: Sibling gathering embeds under the same parent target different parent keys.
- `TS0490002`: An embed's `on` mapping covers neither the parent's identity key nor the child's identity key.
- `TS0490005`: A flat embed contributes a field name already occupied by the parent or another embed.
- `TS0490007`: An embed declares no `key` and its stream has no primary key or unique index.
- `TS0490008`: An embed declares no `key`, and the source table has no primary key but multiple candidate unique indexes. Provide `key: [...]` explicitly.
- `TS0490009`: A pointed-at referenced level itself declares nested `embed` definitions.
- `TS0490014`: A flat embed matched more than one live child row for one parent document.
- `TS0490017`: The requested `state.database` conflicts with the database already active for that Nest namespace on this server process.
- `TS0490020`: More documents point to a single referenced row than the configured fanout capacity limit permits.
- `TS0490026`: An update on a stream tracking key changes emitted a before image missing required key columns (such as minimal binlog row images). Configure full before images (such as MySQL `binlog_row_image=FULL`).
- `TS0490027`: An update on a stream behind an embed updated a pointed-at reference without an earlier row image. Configure full before images (such as PostgreSQL `REPLICA IDENTITY FULL`).
- `TS0490028`: An `orOn` alternative matches the parent's key instead of a shared referenced row.

### Related guides

- [Assemble documents with nest](/docs/guides/assemble-documents-with-nest) for
  a complete MySQL-and-PostgreSQL authoring and verification sequence.
- [Handle structural key changes with nest](/docs/guides/nest-structural-key-changes)
  before enabling `trackKeyChanges`.
- [Plan nest capacity and delivery behavior](/docs/guides/nest-throughput) for
  whole-document writes, final-state delivery, and capacity planning.

## `aggregate`

`aggregate` groups rows from one stream and maintains one output row per group
across initial snapshots and continuous CDC.

```yaml
- id: revenue-by-region
  from: [orders]
  type: aggregate
  where: "=after.status != 'cancelled'"
  groupBy:
    region: $region
  fields:
    order_count:
      count: true
    total_revenue:
      sum: $amount
      type: decimal
      default: 0
    latest_order_at:
      max: $created_at
```

### Fields and input rules

| Field | Required | Meaning |
|---|---|---|
| `from` | Yes | Exactly one input: a source table, or a `map` or `union` step over source tables. Upstream `filter` steps are rejected (`TS0500002`); outputs of `nest` or `join` are not accepted. |
| `key` | When input has no PK | Columns identifying one input row. Defaults to the input's primary key when present. |
| `where` | No | `=<expression>` CEL predicate over each input row. Use `where` instead of an upstream `filter` step (which validation rejects with `TS0500002`) so rows that stop matching cleanly leave their group. |
| `groupBy` | No | Output key fields mapping output names to `$column` or `=expression`. Omitting `groupBy` maintains one global row keyed `aggregate: <step-id>`. |
| `fields` | Yes | Up to 64 output fields (`TS0500018`), using the same functions and optional `filter`, `type`, and `default` modifiers as [`nest` rollups](#rollup-fields). |

### Target policy, rebuilds, and fault isolation

- **Target full-load policy**: A view or `serve.sync` reading an `aggregate`
  step must set `on_full_load: clear` or `on_full_load: fail` (`TS0500012`) so
  deleted groups do not linger after a full load.
- **Definition changes**: Changing an existing aggregate step's grouping, key,
  predicate, or field definitions is rejected on retained state with `TS0500011`.
  Clear state and run a full load to rebuild.
- **Per-group error isolation**: Arithmetic overflow (`TS0500008`), column type
  mismatch (`TS0500009`), or a non-exact `type` conversion (`TS0500010`) holds
  only the affected group at its last good output and marks it under
  `__tap.aggregate.<step>`. Other groups continue processing normally.
- **Online check and repair**: Compare a running step's emitted totals against
  its stored input rows, or recompute and re-emit them, with
  `tapstate aggregate <pipeline-id> <step> [--group name=value,...] [--repair]`
  or the REST `:check` and `:repair` endpoints.
- **Metrics**: Pipeline metrics expose `aggregateRows.<step>`,
  `aggregateGroups.<step>`, `aggregateStateEntries.<step>`,
  `aggregateTombstones.<step>`, `aggregateLargestGroupRows.<step>`,
  `aggregateFailedGroups.<step>`, `aggregateInputs.<step>`,
  `aggregateStateWrites.<step>`, and `aggregateOrderConflicts.<step>`.

In **Pipeline builder**, single-stream **Aggregate** steps support visual configuration of grouped and global aggregations plus custom destination table names. Interactive live preview evaluates an ephemeral sample in memory and discards temporary state immediately; preview counts and totals reflect only the sampled rows rather than a full dataset scan.

### Current limits

- Runs on a single node (`parallelism: 1`).
- Result Preview runs against an ephemeral in-memory sample rather than a full dataset scan.
- `HAVING`, top-N, window functions, clock helpers (`now()`, `today()`), and
  decimal literal comparisons in `where` or field `filter` are not supported.

## `join`

```yaml
- id: customer-orders
  from:
    orders: orders
    customers: customers
  type: join
  engine: builtin
  sql: |
    SELECT o.id AS order_id, o.amount, c.name AS customer_name, c.tier
    FROM orders o
    LEFT JOIN customers c ON o.customer_id = c.id
```

`join` maintains a flattened streaming view as source tables change, applying the same SQL
logic to initial snapshot loads and continuous change-data capture.

### Prerequisites and relationship rules

- **Execution engine**: The step requires `engine: builtin`. It has no default; the built-in carrier is the only engine supported for joins.
- **Single driving fact source**: The `FROM` clause must designate exactly one driving
  fact table. All dimension tables must join directly to this driving source.
  Dimension-to-dimension chains are unsupported.
- **Dimension key uniqueness (no fan-out)**: Each joined dimension must be unique on its
  complete join key. One fact row produces at most one output row. If duplicate dimension
  keys arrive from the source, the later-arriving row displaces the earlier match and logs
  a WARNING diagnostic (`TS0440011`). One-to-many or many-to-many
  fan-out is not supported.
- **Output key projection**: For default `upsert` sync targets, every primary-key column
  of the driving fact table must be directly projected in the `SELECT` statement (aliases
  are allowed, such as `o.id AS order_id`). Expressions cannot substitute for key columns.
  If any driving primary-key column is missing, startup fails with `TS0360015`.
  Append-only targets are exempt from this requirement.

### SQL subset

| Construct | Supported boundary |
|---|---|
| Joins | `INNER JOIN`, `LEFT JOIN` on equality conditions directly from the driving source to each dimension. `RIGHT JOIN` is normalized to `LEFT JOIN` with swapped operands. |
| `ON` conditions | Conjunctions (`AND`) of qualified column equalities, including composite keys. Single-table `LEFT JOIN` also supports ordered fallback `OR` branches (see below). |
| Projection | Direct column references, column aliases, and supported per-row scalar expressions. |
| Unsupported | `FULL OUTER`, `CROSS`, `NATURAL`, non-equality joins (`<`, `>`, `!=`), `WHERE`, `DISTINCT`, `GROUP BY`, `HAVING`, aggregates, window functions (`OVER`), subqueries, `ORDER BY`, `LIMIT`. |

### Ordered fallback `OR` joins

A single-table `LEFT JOIN` supports ordered `OR` fallback branches in its `ON` clause:

```sql
SELECT o.id AS order_id, o.amount, c.name AS customer_name
FROM orders o
LEFT JOIN customers c
  ON o.customer_id = c.id
  OR o.account_code = c.account_code
```

- Each `OR` branch must be a conjunction (`AND`) of qualified column equalities,
  and the dimension table must be unique on each branch's key.
- Branches are tried left to right; the first live match wins, producing at most
  one output row per fact row (no fan-out).
- Queries using `OR` joins must qualify column references and cannot use
  `SELECT *` or `SELECT alias.*`.
- `OR` conditions in `INNER JOIN` or `RIGHT JOIN` are rejected.

### Join input restrictions

Each alias in a Join's `from` mapping must resolve to one physical source
table. It cannot refer to a previous transform step or a table pattern, even
when that pattern currently matches one table.

Validation and apply reject these inputs with `TS0010030` (not a table) or
`TS0010031` (table pattern). An older stored definition is refused at start
with `TS0360013`. SQL whose columns cannot be resolved fails startup with
`TS0360014` instead of remaining `NEW`.

Keep every dimension unique on its complete join key. A duplicate key replaces
the earlier match; the engine does not enforce dimension uniqueness or fan out
one fact into multiple output rows.

### Join diagnostics

- `TS0010030` / `TS0360013`: A join input refers to a transform step or non-table stream instead of a physical source table.
- `TS0010031`: A join input resolves to a table regex pattern instead of one literal table.
- `TS0360011`: The driving fact table has no discovered primary key.
- `TS0360012`: The SQL query references a source table alias not declared in the step's `from` mapping.
- `TS0360014`: The SQL query is invalid or references columns that cannot be resolved.
- `TS0360015`: The join `SELECT` list omits a primary-key column of the driving fact table required by an upsert target.
- `TS0440011`: A second dimension row arrived under an existing join key, displacing the earlier row.
