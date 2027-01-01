export const incidents = [
  { id: 'INC-101', service: 'billing', title: '決済 webhook の遅延', status: 'open', severity: 'critical', owner: '山田', detail: '決済完了イベントの反映が遅れています。' },
  { id: 'INC-102', service: 'search', title: '索引更新の失敗', status: 'acknowledged', severity: 'warning', owner: '佐藤', detail: '夜間バッチの索引更新が失敗しました。' },
  { id: 'INC-103', service: 'billing', title: '請求書の文字化け', status: 'resolved', severity: 'info', owner: '鈴木', detail: '旧字体を含む顧客名の表示を修正済みです。' },
];

export const initialState = {
  incidents,
  filters: { query: '', service: 'all', status: 'all' },
  selectedId: null,
  loadState: { status: 'ready', message: null },
};
