import { isAlias, isScalar, type Document } from 'yaml';

export function workflowYamlValue(document: Document, input: unknown): unknown {
  const node = isAlias(input) ? input.resolve(document) : input;
  return isScalar(node) ? node.value : node;
}
