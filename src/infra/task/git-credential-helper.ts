function gitCredentialCommand(program: string): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return `!${quote(process.execPath)} -e ${quote(program)}`;
}

/** Git invokes this static helper with `get`, `store`, or `erase`. Credentials stay in the child environment. */
export function remoteGitCredentialHelper(): string {
  const program = `if(process.argv[1]==='get'){const fs=require('node:fs');const fields=Object.fromEntries(fs.readFileSync(0,'utf8').trim().split('\\n').map(x=>{const i=x.indexOf('=');return [x.slice(0,i),x.slice(i+1)]}));const url=new URL(process.env.TAKT_REMOTE_GIT_ORIGIN);if(fields.protocol===url.protocol.slice(0,-1)&&fields.host===url.host){process.stdout.write('username=x-access-token\\npassword='+process.env.TAKT_REMOTE_GIT_TOKEN+'\\n\\n')}}`;
  return gitCredentialCommand(program);
}

export function goalRefGitCredentialHelper(): string {
  return gitCredentialCommand(`
const operation = process.argv[1];
if (operation === 'get' || operation === 'store' || operation === 'erase') {
  const fs = require('node:fs');
  const fields = new Map();
  const scope = ['protocol', 'host', 'path'];
  const request = [];
  for (const line of fs.readFileSync(0, 'utf8').split('\\n')) {
    if (line === '') break;
    const i = line.indexOf('=');
    if (i < 1) process.exit(0);
    const field = line.slice(0, i);
    if (scope.includes(field) || field === 'username') {
      if (fields.has(field)) process.exit(0);
      fields.set(field, line.slice(i + 1));
    } else if (field !== 'url') {
      request.push(line);
    }
  }
  const { TAKT_GOAL_REF_HOST: host, TAKT_GOAL_REF_PATH: path,
    TAKT_GOAL_REF_USERNAME: username, TAKT_GOAL_REF_PASSWORD: password,
    TAKT_GOAL_REF_CONFIG_PARAMETERS: originalParameters, ...env } = process.env;
  if (fields.get('protocol') !== 'https' || fields.get('host') !== host
    || fields.get('path') !== path || username === undefined || password === undefined) process.exit(0);

  if (password !== '') {
    if (operation === 'get') process.stdout.write('username=' + username + '\\npassword=' + password + '\\n\\n');
  } else {
    // Restore the Git config inherited before the observation added its scoped helper.
    if (originalParameters === undefined) delete env.GIT_CONFIG_PARAMETERS;
    else env.GIT_CONFIG_PARAMETERS = originalParameters;
    const action = { get: 'fill', store: 'approve', erase: 'reject' }[operation];
    const user = operation === 'get' ? username : fields.get('username') ?? username;
    const input = ['protocol=https', 'host=' + host, 'path=' + path, 'username=' + user, ...request, '', ''].join('\\n');
    const { spawnSync } = require('node:child_process');
    const result = spawnSync('git', ['-c', 'core.askPass=', 'credential', action], { env, input, encoding: 'utf8' });
    if (operation === 'get' && result.status === 0) {
      // Preserve the transport's destination when returning the credential.
      const output = result.stdout.split('\\n').filter(line => ![...scope, 'url'].includes(line.split('=', 1)[0]));
      process.stdout.write(output.join('\\n'));
    }
  }
}`);
}
