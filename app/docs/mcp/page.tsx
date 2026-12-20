import type { Metadata } from 'next';
import Link from 'next/link';
import { docsBaseUrl } from '@/lib/shared';
import { McpRedirectEffect } from './mcp-redirect';

const targetPath = '/docs/reference/mcp';
const canonicalUrl = new URL(targetPath, docsBaseUrl).toString();

export const metadata: Metadata = {
  title: 'Redirecting to MCP reference',
  description: 'This short link redirects to the tapstate MCP reference documentation.',
  alternates: {
    canonical: canonicalUrl,
  },
  robots: {
    index: false,
    follow: true,
  },
};

export default function McpRedirectPage() {
  return (
    <main className="mx-auto flex min-h-[50vh] max-w-xl flex-col items-start justify-center px-6 py-16">
      <meta httpEquiv="refresh" content={`0;url=${targetPath}`} />
      <McpRedirectEffect target={targetPath} />
      <h1 className="text-xl font-semibold tracking-tight text-fd-foreground">
        Redirecting to MCP reference
      </h1>
      <p className="mt-2 text-sm text-fd-muted-foreground">
        The MCP documentation has a canonical home at{' '}
        <Link href={targetPath} className="underline underline-offset-4 hover:text-fd-foreground">
          {targetPath}
        </Link>
        .
      </p>
    </main>
  );
}
