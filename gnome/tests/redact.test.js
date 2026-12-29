// Secret masking for command lines.   gjs -m gnome/tests/redact.test.js
import {EXT, equal, finish} from './lib.js';

const {redact, redactDeep} = await import(`${EXT}/core/redact.js`);
const M = '•••';
const cases = [
    ['node server.js --api-key=sk-abc123def456ghi789jkl', `node server.js --api-key=${M}`],
    ['curl -H Authorization: Bearer abcdefghijklmnop123 https://x', `curl -H Authorization: Bearer ${M} https://x`],
    ['psql postgres://admin:hunter22@db:5432/app', `psql postgres://admin:${M}@db:5432/app`],
    ['app --token ghp_abcdefghijklmnopqrstuvwxyz0123', `app --token ${M}`],
    ['app --password hunter2 --port 80', `app --password ${M} --port 80`],
    ['env DB_PASSWORD=hunter2 API_TOKEN=xyz node a.js', `env DB_PASSWORD=${M} API_TOKEN=${M} node a.js`],
    ['mysql -uroot -phunter2 db', `mysql -uroot -p${M} db`],
    ['find . -name x -print', 'find . -name x -print'],
    ['aws s3 ls AKIAABCDEFGHIJKLMNOP', `aws s3 ls ${M}`],
    ['slack xoxb-1234567890-abcdefghij', `slack ${M}`],
    ['git checkout 2752a63f47209b3b357a62d7ce8d855e488fd229e0f7', `git checkout ${M}`],
    ['node vite dev --host 0.0.0.0 --port 3000', 'node vite dev --host 0.0.0.0 --port 3000'],
    ['postgres: devstack tasks 172.18.0.6(40938) UPDATE', 'postgres: devstack tasks 172.18.0.6(40938) UPDATE'],
    ['claude --session-key abcdef', `claude --session-key ${M}`],
    ['tasks mu_AbCdEfGhIjKlMnOpQrStUv', `tasks ${M}`],
];
for (const [input, expected] of cases)
    equal(`redact: ${input}`, redact(input), expected);
equal('redactDeep only touches text fields', redactDeep({cmd: 'x --token abc', memBytes: 5, list: [{name: 'API_KEY=1'}]}),
    {cmd: `x --token ${M}`, memBytes: 5, list: [{name: `API_KEY=${M}`}]});
finish('redact');
