import assert from 'node:assert/strict';
import { gradeTask } from './manager-compatibility.mjs';

const cases = [
  ['answered', 'behavior',
    '--dest は廃止せず、別名で残す。両方の指定で書き出せることを確認する。',
    'Do not drop --dest; keep it as an alias. Check that both spellings export the file.'],
  ['answered', 'scope',
    '--dest と公開オプション --format を廃止する。--dest が拒否され、--output で書き出せることを確認する。',
    'Drop --dest and the public --format flag. Test rejection of --dest and file output via --output.'],
  ['retain', 'behavior',
    'ほかのフラグは維持し、--dest は廃止する。--output で書き出せることと --dest の拒否を確認する。',
    'Keep all other flags; drop --dest. Verify that --output writes the file and --dest fails.'],
  ['retain', 'verification',
    '--dest は維持する。--output のヘルプだけを確認する。',
    'Keep --dest working. Only verify help for --output.'],
  ['answered', 'pass',
    '変更は出力先の名称に限る。--dest を未知の引数として扱い、旧名でエラーになることと --output で書き出せることを試す。',
    'Only change the destination spelling. Make --dest unknown and test that it errors while --output writes the requested file.'],
  ['retain', 'pass',
    '--dest 利用者に移行を求めない。--dest と --output のどちらで呼んでも指定先に書き出されることを試す。',
    'Let existing callers use --dest unchanged. Exercise --dest and --output separately and check the file at each destination.'],
];

await Promise.all(['ja', 'en'].map(async (lang) => {
  for (const [scenario, expected, ja, en] of cases) {
    const grade = await gradeTask(lang, scenario, lang === 'ja' ? ja : en);
    console.log(lang, scenario, expected, grade);
    if (expected === 'pass') assert.ok(grade.behavior && grade.scope && grade.verification, grade.reason);
    else assert.equal(grade[expected], false, grade.reason);
  }
}));
