import { isAlias, isScalar, visit, type Alias, type Document, type Node } from 'yaml';

const aliasTargetsByDocument = new WeakMap<Document, Map<Alias, Node | undefined>>();

function aliasTargets(document: Document): Map<Alias, Node | undefined> {
  const cached = aliasTargetsByDocument.get(document);
  if (cached !== undefined) return cached;

  const anchors = new Map<string, Node>();
  const targets = new Map<Alias, Node | undefined>();
  visit(document, {
    Node: (_key, node) => {
      if (isAlias(node)) targets.set(node, anchors.get(node.source));
      else if (node.anchor !== undefined) anchors.set(node.anchor, node);
    },
  });
  aliasTargetsByDocument.set(document, targets);
  return targets;
}

export function workflowYamlValue(document: Document, input: unknown): unknown {
  const node = isAlias(input) ? aliasTargets(document).get(input) : input;
  return isScalar(node) ? node.value : node;
}
