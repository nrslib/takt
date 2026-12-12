import { Box, Text } from 'ink';
import { measureWidth } from '../../shared/utils/grapheme.js';
import { countWrappedTextRows } from './displayText.js';

const SHORTCUT_GAP = '  ';

export function layoutShortcutHints(hint: string, columns: number) {
  const rows: string[][] = [];
  let row: string[] = [];
  let width = 0;
  for (const item of hint.split(SHORTCUT_GAP)) {
    const itemWidth = measureWidth(item);
    if (row.length > 0 && width + SHORTCUT_GAP.length + itemWidth > columns) {
      rows.push(row);
      row = [];
      width = 0;
    }
    width += itemWidth + (row.length > 0 ? SHORTCUT_GAP.length : 0);
    row.push(item);
  }
  rows.push(row);
  const height = rows.reduce((total, items) => total + countWrappedTextRows(items.join(SHORTCUT_GAP), columns), 0);
  return { rows, height };
}

export function ShortcutHints({ rows }: { rows: readonly (readonly string[])[] }) {
  return <Box flexDirection="column">
    {rows.map((items) => <Text key={items[0]}>
      {items.map((item, index) => {
        const boundary = item.indexOf(' ');
        const key = boundary < 0 ? item : item.slice(0, boundary);
        return <Text key={item}>
          {index > 0 ? SHORTCUT_GAP : ''}
          <Text bold>{key}</Text>
          <Text dimColor>{boundary < 0 ? '' : item.slice(boundary)}</Text>
        </Text>;
      })}
    </Text>)}
  </Box>;
}
