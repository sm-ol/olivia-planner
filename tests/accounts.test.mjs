import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {handleAPI} from '../worker/api.mjs';

function database() {
    const sql = new DatabaseSync(':memory:');
    sql.exec('PRAGMA foreign_keys=ON');
    sql.exec(readFileSync(new URL('../drizzle/0000_accounts.sql', import.meta.url), 'utf8'));
    sql.exec(readFileSync(new URL('../drizzle/0001_task_dependencies.sql', import.meta.url), 'utf8'));
    const db = {prepare(query) {
        let values = [];
        return {
            bind(...args) { values = args; return this; },
            async first() { return sql.prepare(query).get(...values) || null; },
            async all() { return {results: sql.prepare(query).all(...values)}; },
            async run() {
                const statement = sql.prepare(query);
                if (statement.columns().length) return {results: statement.all(...values), meta: {changes: 0}};
                return {meta: statement.run(...values)};
            },
        };
    }, async batch(statements) {
        sql.exec('BEGIN');
        try { const results = []; for (const statement of statements) results.push(await statement.run()); sql.exec('COMMIT'); return results; }
        catch (error) { sql.exec('ROLLBACK'); throw error; }
    }};
    return {sql, db};
}

function client(db, ip = '127.0.0.1') {
    let cookie = '';
    return {get cookie() { return cookie; }, set cookie(value) { cookie = value; },
        async call(path, method = 'GET', data, headers = {}) {
            const response = await handleAPI(new Request('https://olivia.test' + path, {
                method, headers: {'Origin': 'https://olivia.test', 'Content-Type': 'application/json', 'Cookie': cookie, 'cf-connecting-ip': ip, ...headers},
                body: data === undefined ? undefined : JSON.stringify(data),
            }), {DB: db});
            if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
            return response;
        },
    };
}
const credentials = {username: 'alice', password: 'A long secure phrase 123'};

test('dependencies: chains, multiple prerequisites, blocked completion, cycles and atomic rollback', async () => {
    const {db, sql} = database();
    const c = client(db);
    await c.call('/api/auth/register', 'POST', credentials);
    const create = async data => {
        const response = await c.call('/api/v1/tasks', 'POST', data);
        assert.equal(response.status, 201, await response.clone().text());
        return response.json();
    };
    const patch = (task, data) => c.call('/api/v1/tasks/' + task.num, 'PATCH', data);
    const a = await create({text: 'A'});
    const b = await create({text: 'B', depends_on: [a.num]});
    const z = await create({text: 'Independent'});
    const d = await create({text: 'D', depends_on: [b.num, z.num]});
    assert.deepEqual(d.depends_on, [b.num, z.num]);
    const get = async task => (await c.call('/api/v1/tasks/' + task.num)).json();
    assert.deepEqual((await get(d)).depends_on, [b.num, z.num]);
    assert.equal((await patch(d, {completed: true})).status, 409);
    assert.equal((await patch(b, {completed: true})).status, 409);
    assert.equal((await patch(a, {depends_on: [a.num]})).status, 409);
    assert.equal((await patch(a, {depends_on: [b.num]})).status, 409);
    assert.equal((await patch(a, {depends_on: [d.num]})).status, 409);
    assert.deepEqual((await get(a)).depends_on, []);
    assert.equal((await patch(b, {text: 'Should roll back', depends_on: [d.num]})).status, 409);
    assert.equal((await get(b)).text, 'B');
    assert.deepEqual((await get(b)).depends_on, [a.num]);
    assert.equal((await patch(a, {completed: true})).status, 200);
    assert.equal((await patch(b, {completed: true})).status, 200);
    assert.equal((await patch(d, {completed: true})).status, 409);
    assert.equal((await patch(z, {completed: true})).status, 200);
    assert.equal((await patch(d, {completed: true})).status, 200);
    assert.equal((await patch(a, {completed: false})).status, 409);
    assert.equal((await patch(d, {completed: false})).status, 200);
    assert.equal((await patch(b, {completed: false})).status, 200);
    assert.equal((await patch(a, {completed: false})).status, 200);
    assert.equal((await patch(b, {depends_on: [], completed: true})).status, 200);
    assert.equal((await patch(b, {depends_on: [a.num]})).status, 409);
    assert.equal((await patch(b, {depends_on: [a.num], completed: false})).status, 200);
    assert.equal((await c.call('/api/v1/tasks/' + a.num, 'DELETE')).status, 204);
    assert.deepEqual((await get(b)).depends_on, []);
    assert.equal((await patch(b, {completed: true})).status, 200);
    sql.close();
});

test('dependency validation, ownership, missing tasks and creation rollback', async () => {
    const {db, sql} = database();
    const a = client(db), b = client(db, '127.0.0.2');
    await a.call('/api/auth/register', 'POST', credentials);
    await b.call('/api/auth/register', 'POST', {...credentials, username: 'bob'});
    const foreign = await (await b.call('/api/v1/tasks', 'POST', {text: 'Private'})).json();
    for (const value of [null, {}, '1', [1, 1], ['1'], [0], [-1], [1.5], [true], Array.from({length: 51}, (_, i) => i + 1)]) {
        assert.equal((await a.call('/api/v1/tasks', 'POST', {text: 'Bad', depends_on: value})).status, 422);
    }
    for (const ids of [[foreign.num], [9999]]) {
        assert.equal((await a.call('/api/v1/tasks', 'POST', {text: 'Should not exist', depends_on: ids})).status, 409);
        assert.deepEqual(await (await a.call('/api/v1/tasks')).json(), []);
    }
    const own = await (await a.call('/api/v1/tasks', 'POST', {text: 'Own'})).json();
    assert.equal((await b.call('/api/v1/tasks/' + own.num, 'PATCH', {depends_on: [foreign.num]})).status, 404);
    assert.equal((await a.call('/api/v1/tasks/' + own.num, 'PATCH', {depends_on: [foreign.num]})).status, 409);
    assert.deepEqual((await (await b.call('/api/v1/tasks')).json())[0].depends_on, []);
    sql.close();
});

test('account deletion requires password and confirmation, cascades tasks and all sessions, preserves other users', async () => {
    const {db, sql} = database();
    const alice = client(db), otherDevice = client(db, '127.0.0.3'), bob = client(db, '127.0.0.2');
    const deletion = {password: credentials.password, confirm: true};
    assert.equal((await alice.call('/api/auth/account', 'DELETE', deletion)).status, 401);
    await alice.call('/api/auth/register', 'POST', credentials);
    await otherDevice.call('/api/auth/login', 'POST', credentials);
    await bob.call('/api/auth/register', 'POST', {...credentials, username: 'bob'});
    const task = await (await alice.call('/api/v1/tasks', 'POST', {text: 'Alice only'})).json();
    await bob.call('/api/v1/tasks', 'POST', {text: 'Bob stays'});
    assert.equal((await alice.call('/api/auth/account', 'DELETE', {...deletion, password: 'wrong password'})).status, 403);
    assert.equal((await alice.call('/api/auth/account', 'DELETE', {password: credentials.password})).status, 422);
    assert.equal((await alice.call('/api/auth/account', 'DELETE', {...deletion, user_id: 'bob'})).status, 422);
    assert.equal((await alice.call('/api/auth/account', 'DELETE', deletion, {Origin: 'https://evil.test'})).status, 403);
    assert.equal((await alice.call('/api/v1/tasks/' + task.num)).status, 200);
    const originalCookie = alice.cookie;
    const deleted = await alice.call('/api/auth/account', 'DELETE', deletion);
    assert.equal(deleted.status, 200);
    assert.match(deleted.headers.get('set-cookie'), /Max-Age=0/);
    alice.cookie = originalCookie;
    assert.equal((await alice.call('/api/auth/me')).status, 401);
    assert.equal((await otherDevice.call('/api/v1/tasks')).status, 401);
    assert.equal((await alice.call('/api/auth/login', 'POST', credentials)).status, 401);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM users WHERE username = 'alice'").get().n, 0);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM tasks WHERE num = ?').get(task.num).n, 0);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
    assert.equal((await (await bob.call('/api/v1/tasks')).json())[0].text, 'Bob stays');
    sql.close();
});

test('account deletion attempts are rate limited', async () => {
    const {db, sql} = database();
    const c = client(db);
    await c.call('/api/auth/register', 'POST', credentials);
    for (let i = 0; i < 5; i++) assert.equal((await c.call('/api/auth/account', 'DELETE', {})).status, 422);
    assert.equal((await c.call('/api/auth/account', 'DELETE', {password: credentials.password, confirm: true})).status, 429);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM users').get().n, 1);
    sql.close();
});

test('registration, sessions, task isolation, persistence, login and logout', async () => {
    const {db, sql} = database();
    const alice = client(db), bob = client(db, '127.0.0.2');
    assert.equal((await alice.call('/api/v1/tasks')).status, 401);
    const registration = await alice.call('/api/auth/register', 'POST', credentials);
    assert.equal(registration.status, 201);
    assert.match(registration.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
    const user = sql.prepare('SELECT * FROM users').get();
    assert.notEqual(user.password_hash, credentials.password);
    assert.match(user.password_hash, /^scrypt:/);
    assert.equal((await alice.call('/api/auth/register', 'POST', credentials)).status, 409);
    assert.equal((await bob.call('/api/auth/register', 'POST', {...credentials, username: 'bob'})).status, 201);
    const task = await (await alice.call('/api/v1/tasks', 'POST', {text: 'Личная задача', priority: 'high'})).json();
    assert.equal(task.text, 'Личная задача');
    assert.equal('user_id' in task, false);
    assert.deepEqual(await (await bob.call('/api/v1/tasks')).json(), []);
    for (const method of ['GET', 'PATCH', 'DELETE']) {
        assert.equal((await bob.call('/api/v1/tasks/' + task.num, method, method === 'PATCH' ? {text: 'attack'} : undefined)).status, 404);
    }
    assert.equal((await alice.call('/api/v1/tasks/' + task.num, 'PATCH', {completed: true})).status, 200);
    assert.equal((await (await alice.call('/api/v1/tasks')).json())[0].completed, true);
    const oldCookie = alice.cookie;
    assert.equal((await alice.call('/api/auth/logout', 'POST')).status, 200);
    alice.cookie = oldCookie;
    assert.equal((await alice.call('/api/auth/me')).status, 401);
    assert.equal((await alice.call('/api/auth/login', 'POST', {...credentials, password: 'Definitely wrong 123'})).status, 401);
    assert.equal((await alice.call('/api/auth/login', 'POST', {...credentials, username: 'unknown'})).status, 401);
    const secondDevice = client(db, '127.0.0.3');
    assert.equal((await secondDevice.call('/api/auth/login', 'POST', credentials)).status, 200);
    assert.notEqual(secondDevice.cookie, oldCookie);
    assert.equal((await (await secondDevice.call('/api/v1/tasks')).json())[0].text, 'Личная задача');
    sql.prepare('UPDATE sessions SET expires_at = 0 WHERE user_id = ?').run(user.id);
    assert.equal((await secondDevice.call('/api/auth/me')).status, 401);
    sql.close();
});

test('validation rejects malformed credentials before password hashing', async () => {
    const {db, sql} = database();
    const c = client(db);
    for (const data of [null, [], {}, {username: 'ab', password: credentials.password},
        {username: '<script>', password: credentials.password}, {...credentials, password: 'short'},
        {...credentials, password: 123}, {...credentials, password: 'a'.repeat(129)},
        {...credentials, username: 'a'.repeat(33)}, {...credentials, role: 'admin'}]) {
        assert.equal((await c.call('/api/auth/register', 'POST', data)).status, 422);
    }
    assert.equal(sql.prepare('SELECT count(*) AS n FROM users').get().n, 0);
    sql.close();
});

test('CSRF, body limits, rate limits, task validation and safe literal text', async () => {
    const {db, sql} = database();
    const c = client(db);
    assert.equal((await c.call('/api/auth/register', 'POST', credentials, {Origin: 'https://evil.test'})).status, 403);
    assert.equal((await c.call('/api/auth/register', 'POST', credentials, {Origin: ''})).status, 403);
    assert.equal((await c.call('/api/auth/register', 'POST', credentials, {'Content-Type': 'text/plain'})).status, 415);
    assert.equal((await c.call('/api/auth/register', 'POST', {text: 'x'.repeat(33000)})).status, 413);
    assert.equal((await c.call('/api/auth/register', 'POST', credentials)).status, 201);
    for (const data of [{text: ''}, {text: null}, {text: 1}, {text: 'a'.repeat(201)},
        {text: 'ok', description: 'a'.repeat(3001)}, {text: 'ok', user_id: 'other'},
        {text: 'ok', due_date: '2027-02-29'}, {text: 'ok', due_date: 42}, {text: 'ok', priority: 'urgent'}]) {
        assert.equal((await c.call('/api/v1/tasks', 'POST', data)).status, 422);
    }
    const literal = "<script>alert(1)</script>'; DROP TABLE users; --";
    const task = await (await c.call('/api/v1/tasks', 'POST', {text: literal, due_date: '2028-02-29'})).json();
    assert.equal(task.text, literal);
    assert.equal((await c.call('/api/v1/tasks/' + task.num, 'PATCH', {completed: 'true'})).status, 422);
    assert.equal((await c.call('/api/v1/tasks/' + task.num, 'PATCH', {})).status, 422);
    assert.equal((await c.call('/api/v1/tasks/' + task.num, 'PATCH', {due_date: null, completed: true})).status, 200);
    assert.equal((await c.call('/api/v1/tasks/' + task.num, 'DELETE')).status, 204);
    // Invalid attempts also count toward the IP limit.
    let blocked = false;
    for (let i = 0; i < 11; i++) if ((await c.call('/api/auth/register', 'POST', {})).status === 429) blocked = true;
    assert.equal(blocked, true);
    sql.close();
});
