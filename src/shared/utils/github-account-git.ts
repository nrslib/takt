export const GITHUB_ACCOUNT_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['credential.https://github.com.helper', ''],
  ['credential.https://github.com.helper', '!gh auth git-credential'],
  ['url.https://github.com/.insteadOf', 'git@github.com:'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com:22/'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com:443/'],
  ['url.https://github.com/.insteadOf', 'ssh://git@ssh.github.com:443/'],
  ['url.https://github.com/.insteadOf', 'git+ssh://git@github.com/'],
  ['url.https://github.com/.insteadOf', 'ssh+git://git@github.com/'],
];
