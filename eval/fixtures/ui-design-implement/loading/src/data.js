export const devices = [
  { id: 'dev-01', name: '受付端末 01', kind: 'tablet', assignee: '受付', lastCheckedAt: '2026-12-24 09:30' },
  { id: 'dev-02', name: '会議室 A 操作盤', kind: 'controller', assignee: '総務', lastCheckedAt: '2026-12-24 10:15' },
  { id: 'dev-03', name: '在庫スキャナ 03', kind: 'scanner', assignee: '倉庫', lastCheckedAt: '2026-12-23 17:45' },
];

export const initialState = {
  devices,
  query: '',
  loadState: { status: 'ready', message: null },
};
