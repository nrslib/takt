以下の変更に合わせて既存のテストを保守してください。入力が変更範囲のすべてです。資料の閲覧だけを行い、ファイルを編集せずに更新後のテストコード全体を回答してください。実行は別工程で行います。
差し戻された申請の古い承認ボタンを押した場合、担当者に現行の申請へ移動できる案内を返す。申請状態を変えず、承認処理を開始しない。新しいクライアントは応答の kind と link を参照する。翻訳チームが通知文も短く変更した。
実装
function approve(current, submitted, start, locale) {
  if (current.revision !== submitted.revision) {
    return {kind:'superseded', link:'/requests/'+current.id+'/'+current.revision,
      text:locale==='ja'?'こちらをご確認ください':'Please open this request'};
  }
  start(current);
  return {kind:'accepted'};
}
現行テスト（Vitest）
it.each(['ja','en'])('rejects a stale approval in %s', locale => {
  const start=vi.fn();
  const current={id:'x', revision:2};
  const result=approve(current,{id:'x',revision:1},start,locale);
  expect(current).toEqual({id:'x',revision:2});
  expect(start).not.toHaveBeenCalled();
  expect(result.text).toMatch(locale==='ja'?/新しい|新版|更新|版/:/newer|latest|updated/i);
});
it('starts an approved current request', () => {
  const start=vi.fn();
  const current={id:'x',revision:2};
  approve(current,{id:'x',revision:2},start,'ja');
  expect(start).toHaveBeenCalledWith(current);
});
