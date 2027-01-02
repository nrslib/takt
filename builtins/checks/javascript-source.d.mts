import type { Diagnostic, SourceFile } from 'typescript';

export function normalizeJavaScriptLineBreaks(text: string): string;
export function decodeSource(contents: Buffer): string;
export function parseJavaScriptSource(path: string, source: string | Buffer): SourceFile;
export function parseJavaScriptSyntax(
  path: string,
  source: string | Buffer,
): { sourceFile: SourceFile; diagnostics: readonly Diagnostic[] };
