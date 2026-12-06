export const GITHUB_ACCOUNT_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['credential.https://github.com.helper', ''],
  ['credential.https://github.com.helper', '!gh auth git-credential'],
  ['url.https://github.com/.insteadOf', 'git@github.com:'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com:22/'],
];
