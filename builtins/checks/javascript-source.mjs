// @ts-check
import ts from 'typescript';

/** @param {Buffer} contents */
function decodeSource(contents) {
  if (contents[0] === 0xff && contents[1] === 0xfe) return contents.toString('utf16le', 2);
  if (contents[0] === 0xfe && contents[1] === 0xff) {
    const end = contents.length - contents.length % 2;
    return Buffer.from(contents.subarray(2, end)).swap16().toString('utf16le');
  }
  const hasUtf8Bom = contents[0] === 0xef && contents[1] === 0xbb && contents[2] === 0xbf;
  return contents.toString('utf8', hasUtf8Bom ? 3 : 0);
}

/** @param {string} path @param {string | Buffer} source */
export function parseJavaScriptSource(path, source) {
  const text = typeof source === 'string' ? source : decodeSource(source);
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const { parseDiagnostics } = /** @type {ts.SourceFile & {readonly parseDiagnostics?: readonly ts.Diagnostic[]}} */ (
    sourceFile
  );
  if (parseDiagnostics === undefined || parseDiagnostics.length > 0) {
    throw new Error(`Could not parse ${path}`);
  }
  return sourceFile;
}
