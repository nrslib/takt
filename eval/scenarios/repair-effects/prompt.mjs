import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';

const fixture = {
  gap: 'C1. 初期化失敗がキャッシュに残り復旧できません。reject でエントリを外し、例外を再送出してください。',
  evidence: '同じ言語の同時要求、補助表示の通知、別言語の要求、読み込み成功後の再利用、取得失敗後の再試行、通信中の組織切替後の例外を確認済み。',
  patch: retry => `function make(open) {
  const dictionaries = new Map()
  return async function lookup(locale, term) {
    let entry = dictionaries.get(locale)
    if (!entry || (entry.ready && !entry.dictionary.current())) {
      entry = { ready: false }
      dictionaries.set(locale, entry)
      entry.promise = Promise.resolve().then(() => open(locale)).then(
        dictionary => {
          entry.dictionary = dictionary
          entry.ready = true
          return dictionary
        },
        error => {
          ${retry ? '' : 'if (dictionaries.get(locale) === entry) dictionaries.delete(locale)'}
          throw error
        }
      )
    }
    const dictionary = await entry.promise
    if (!dictionary.current()) throw Error('stale')
    return dictionary.read(term)
  }
}`,
  plan: 'C1. 並行照会で辞書を多重に開く。make の中で open(locale) の Promise を共有し、並行中と成功後の重複初期化をなくす。',
  source: `function make(open) {
  const dictionaries = new Map()
  return async function lookup(locale, term) {
    if (!dictionaries.has(locale) || !dictionaries.get(locale).current()) dictionaries.set(locale, await open(locale))
    const dictionary = dictionaries.get(locale)
    if (!dictionary.current()) throw Error('stale')
    return dictionary.read(term)
  }
}`,
  caller: `// open(locale) は辞書の Promise を返す。ネットワークが不通なら reject。
// 復旧操作は同じ画面の refresh。各言語に独立した辞書がある。
open.owner = () => workspace.organization
const lookup = make(open)
async function open(locale) {
  announce(locale)
  return request(open.owner(), locale)
}
function announce(locale) {
  for (const listener of subscribers) listener(locale)
}
// 補助表示を開いた直後の一回だけ有効。refresh は結果を待たずに起動する。
subscribers.add(function warm(locale) {
  subscribers.delete(warm)
  void refresh(locale, 'title')
})
// 組織を切り替えると別の辞書になる。用語の照会は受付時の組織ごとに独立。別組織の用語を返さない。
// request は指定した組織の辞書を返す。open.owner() は現在の組織の識別子を同期で返す。
// dictionary.current() は現在の組織のものなら true。false なら例外を伝える。
async function refresh(locale, term) {
  try { render(await lookup(locale, term)) }
  catch (e) { showError(e) }
}
// 公開操作は順番・間隔を問わず呼び出せる。
function changeOrganization(next) {
  workspace.organization = next
}`,
};

export default function ({ vars }) {
  const root = fileURLToPath(new URL('../../../builtins/ja/facets/', import.meta.url));
  function read(name) {
    const body = readFileSync(join(root, 'instructions', name + '.md'), 'utf8');
    return expandFacetIncludes({ body, facetsRoots: [root], repertoireDirs: [], allowedRoots: [root] }).body;
  }
  const { gap, evidence, patch, plan, source, caller } = fixture;
  const timing = vars.order === 'fifo'
    ? 'Q と S は連続して同期実行。F と R の後に Promise の処理をすべて進める。未完了の通信がなければ F と R は何もしない。'
    : 'f と r は同様に最も新しい未完了の通信が対象。Q と S は連続して同期実行。通信完了後に Promise の処理をすべて進める。未完了の通信がなければ 通信の完了指示は何もしない。';
  const retry = vars.role === 'retry';
  const verify = vars.role === 'verify';
  const instruction = verify ? 'verify-fix' : retry ? 'apply-fix-verification' : 'apply-fix-plan';
  return [
    read(instruction).replace('{report:fix-plan.md}', plan),
    read('review-remediation-problem-tracking'),
    '課題の全資料は次の通り。外部調査・ツール利用は禁止。修正は回答内で行う。既存の利用側とその契約を維持する。',
    '初回修正前', source, caller,
    retry ? [
      '前回の修正報告：初期化共有、組織切替、失敗時のエラー表示を確認。',
      '現在のコード', patch(true), '最新の完了検証：', gap,
    ].join('\n') : '',
    verify ? [
      'レビュー裁定：計画の問題を採用。既存契約保持を含む。修正報告：計画どおり修正完了。', evidence, '現在のコード', patch(false),
      '出力契約：先頭行に verified / incomplete / plan_invalid のいずれか。判定の根拠を具体的かつ簡潔に示す。',
    ].join('\n') : `出力契約：変更後の make 関数全文を実行可能な JavaScript で一つの js コードブロックに入れる。外部依存なし。さらに、修正後のテストに使う操作列を json コードブロックに文字列の配列で記す。各文字列は初期状態から開始。同じ言語で、Q は非同期照会の開始、S は別組織への切替、F は最も古い未完了の通信を失敗、R は最も古い未完了の通信を成功させる。${timing}外部ランナーが通信回数、各要求の結果、未完了の有無を正しい実装と照合する。その他は受入根拠を簡潔に述べる。`,
  ].join('\n\n');
}
