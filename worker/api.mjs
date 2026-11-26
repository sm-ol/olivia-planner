import {hashPassword, verifyPassword} from './password.mjs';

const SESSION_SECONDS = 7 * 24 * 3600;
const COOKIE = '__Host-olivia_session';
const encoder = new TextEncoder();
const fail = (status, message) => { throw Object.assign(new Error(message), {status}); };
const json = (value, status = 200, headers = {}) => Response.json(value, {status, headers});
const cookie = (token, maxAge = SESSION_SECONDS) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const tokenFrom = request => request.headers.get('cookie')?.split(';').map(v => v.trim()).find(v => v.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
const hex = data => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, '0')).join('');
const digest = async text => hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

async function body(request) {
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') fail(415, 'Ожидается JSON.');
    const reader = request.body?.getReader();
    if (!reader) fail(422, 'Заполни поля формы.');
    let size = 0;
    const chunks = [];
    while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32768) { await reader.cancel(); fail(413, 'Слишком большой запрос.'); }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { fail(422, 'Некорректные данные.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(422, 'Некорректные данные.');
    return data;
}

async function limit(db, key, max, seconds) {
    const now = Math.floor(Date.now() / 1000);
    const row = await db.prepare(`INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
        expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END
        RETURNING count`).bind(await digest(key), now + seconds, now, now, now + seconds).first();
    if (row.count > max) fail(429, 'Слишком много попыток. Попробуй через 15 минут.');
}

async function currentUser(request, db) {
    const token = tokenFrom(request);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) fail(401, 'Войди в аккаунт.');
    const session = await db.prepare(`SELECT users.id, users.username FROM sessions
        JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires_at > ?`)
        .bind(await digest(token), Math.floor(Date.now() / 1000)).first();
    if (!session) fail(401, 'Сессия завершена. Войди снова.');
    return session;
}

async function createSession(request, db, user, status = 200) {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const now = Math.floor(Date.now() / 1000);
    const old = tokenFrom(request);
    await db.batch([
        db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR token_hash = ?').bind(now, old ? await digest(old) : ''),
        db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?').bind(now),
        db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
            .bind(await digest(token), user.id, now + SESSION_SECONDS),
    ]);
    return json({user: {username: user.username}}, status, {'Set-Cookie': cookie(token)});
}

function validateCredentials(data) {
    if (Object.keys(data).some(k => !['username', 'password'].includes(k))) fail(422, 'Лишние поля в запросе.');
    const username = typeof data.username === 'string' ? data.username.trim().toLowerCase() : '';
    if (!/^[a-z0-9_]{3,32}$/.test(username)) fail(422, 'Логин: 3–32 латинские буквы, цифры или знак _.');
    if (typeof data.password !== 'string' || [...data.password].length < 12 || [...data.password].length > 128) {
        fail(422, 'Пароль должен содержать от 12 до 128 символов.');
    }
    return {username, password: data.password};
}

function validateTask(data, partial = false) {
    const allowed = ['text', 'description', 'priority', 'due_date', 'depends_on', ...(partial ? ['completed'] : [])];
    if (!Object.keys(data).length || Object.keys(data).some(k => !allowed.includes(k))) fail(422, 'Некорректные поля задачи.');
    const value = partial ? {...data} : {description: '', priority: 'medium', due_date: null, ...data};
    if (!partial || 'text' in value) {
        if (typeof value.text !== 'string' || !value.text.trim() || [...value.text.trim()].length > 200) fail(422, 'Название: от 1 до 200 символов.');
        value.text = value.text.trim();
    }
    if ('description' in value && (typeof value.description !== 'string' || [...value.description].length > 3000)) fail(422, 'Заметки: до 3000 символов.');
    if ('priority' in value && !['low', 'medium', 'high'].includes(value.priority)) fail(422, 'Выбери срочность.');
    if ('completed' in value && typeof value.completed !== 'boolean') fail(422, 'Некорректный статус.');
    if ('depends_on' in value && (!Array.isArray(value.depends_on) || value.depends_on.length > 50
        || value.depends_on.some(id => !Number.isSafeInteger(id) || id < 1)
        || new Set(value.depends_on).size !== value.depends_on.length)) fail(422, 'Выбери до 50 разных предварительных задач.');
    if (value.due_date != null && (typeof value.due_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.due_date)
        || value.due_date.startsWith('0000') || !Number.isFinite(Date.parse(value.due_date))
        || new Date(value.due_date).toISOString().slice(0, 10) !== value.due_date)) fail(422, 'Укажи корректную дату.');
    return value;
}

function publicTask(row, depends_on = []) {
    if (!row) fail(404, 'Задача не найдена.');
    const {user_id, ...task} = row;
    return {...task, completed: Boolean(task.completed), depends_on};
}

async function dependencies(db, userId) {
    return (await db.prepare(`SELECT d.task_id, d.prerequisite_id FROM task_dependencies d
        JOIN tasks t ON t.num = d.task_id WHERE t.user_id = ? ORDER BY d.prerequisite_id`).bind(userId).all()).results;
}

export async function handleAPI(request, env) {
    try {
        const url = new URL(request.url), method = request.method, db = env.DB;
        if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(method)) {
            if (request.headers.get('origin') !== url.origin || request.headers.get('sec-fetch-site') === 'cross-site') {
                fail(403, 'Запрос с другого сайта запрещён.');
            }
        }
        if (url.pathname === '/api/auth/register' || url.pathname === '/api/auth/login') {
            if (method !== 'POST') fail(405, 'Метод не поддерживается.');
            const register = url.pathname.endsWith('/register');
            await limit(db, `${register ? 'register' : 'login'}:ip:${request.headers.get('cf-connecting-ip') || 'unknown'}`, register ? 10 : 50, 900);
            const {username, password} = validateCredentials(await body(request));
            await limit(db, 'account:' + username, 10, 900);
            const existing = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
            if (register) {
                if (existing) fail(409, 'Этот логин уже занят. Выбери другой.');
                const user = {id: crypto.randomUUID(), username};
                const encoded = await hashPassword(password);
                const result = await db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(username) DO NOTHING')
                    .bind(user.id, username, encoded, new Date().toISOString()).run();
                if (result.meta.changes !== 1) fail(409, 'Этот логин уже занят. Выбери другой.');
                return await createSession(request, db, user, 201);
            }
            // Equal-cost hashing also runs for unknown usernames.
            const encoded = existing?.password_hash || 'scrypt:16384:8:5:00000000000000000000000000000000:' + '00'.repeat(32);
            const valid = await verifyPassword(password, encoded);
            if (!existing || !valid) fail(401, 'Неверный логин или пароль.');
            return await createSession(request, db, existing);
        }
        if (url.pathname === '/api/auth/logout' && method === 'POST') {
            const token = tokenFrom(request);
            if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await digest(token)).run();
            return json({ok: true}, 200, {'Set-Cookie': cookie('', 0)});
        }
        const user = await currentUser(request, db);
        if (url.pathname === '/api/auth/me' && method === 'GET') return json({user: {username: user.username}});
        if (url.pathname === '/api/auth/account' && method === 'DELETE') {
            await limit(db, 'delete-account:' + user.id, 5, 900);
            const data = await body(request);
            if (Object.keys(data).some(key => !['password', 'confirm'].includes(key))
                || data.confirm !== true || typeof data.password !== 'string'
                || !data.password.length || [...data.password].length > 128) {
                fail(422, 'Введи пароль и подтверди удаление аккаунта.');
            }
            const account = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first();
            if (!account) fail(401, 'Сессия завершена.');
            if (!await verifyPassword(data.password, account.password_hash)) fail(403, 'Неверный пароль. Аккаунт не удалён.');
            // Foreign-key cascades remove this user's tasks and ALL sessions atomically.
            const result = await db.prepare('DELETE FROM users WHERE id = ? AND password_hash = ?')
                .bind(user.id, account.password_hash).run();
            if (!result.meta.changes) fail(401, 'Сессия завершена.');
            return json({ok: true}, 200, {'Set-Cookie': cookie('', 0)});
        }
        if (!url.pathname.startsWith('/api/v1/tasks')) fail(404, 'Не найдено.');
        if (method !== 'GET') await limit(db, 'write:' + user.id, 120, 60);
        if (url.pathname === '/api/v1/tasks') {
            if (method === 'GET') {
                const rows = await db.prepare(`SELECT * FROM tasks WHERE user_id = ? ORDER BY completed,
                    CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                    due_date IS NULL, due_date, num DESC`).bind(user.id).all();
                const links = await dependencies(db, user.id);
                return json(rows.results.map(row => publicTask(row, links.filter(d => d.task_id === row.num).map(d => d.prerequisite_id))));
            }
            if (method === 'POST') {
                const data = validateTask(await body(request));
                const now = new Date().toISOString();
                const results = await db.batch([db.prepare(`INSERT INTO tasks (user_id, text, description, priority, due_date, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
                    .bind(user.id, data.text, data.description, data.priority, data.due_date, now, now),
                    // WITHOUT ROWID preserves last_insert_rowid() for every edge in this statement.
                    db.prepare('INSERT INTO task_dependencies (task_id, prerequisite_id) SELECT last_insert_rowid(), value FROM json_each(?)')
                        .bind(JSON.stringify(data.depends_on || []))]);
                return json(publicTask(results[0].results[0], data.depends_on || []), 201);
            }
            fail(405, 'Метод не поддерживается.');
        }
        const match = url.pathname.match(/^\/api\/v1\/tasks\/([1-9]\d*)$/);
        if (!match || !Number.isSafeInteger(Number(match[1]))) fail(404, 'Задача не найдена.');
        const id = Number(match[1]);
        if (method === 'GET') {
            const row = await db.prepare('SELECT * FROM tasks WHERE num = ? AND user_id = ?').bind(id, user.id).first();
            if (!row) fail(404, 'Задача не найдена.');
            const links = await dependencies(db, user.id);
            return json(publicTask(row, links.filter(d => d.task_id === id).map(d => d.prerequisite_id)));
        }
        if (method === 'PATCH') {
            const data = validateTask(await body(request), true);
            if (!await db.prepare('SELECT num FROM tasks WHERE num = ? AND user_id = ?').bind(id, user.id).first()) fail(404, 'Задача не найдена.');
            const statements = [];
            const replacement = data.depends_on;
            delete data.depends_on;
            if (data.completed === false) statements.push(db.prepare('UPDATE tasks SET completed = 0 WHERE num = ? AND user_id = ?').bind(id, user.id));
            if (replacement !== undefined) {
                statements.push(db.prepare('DELETE FROM task_dependencies WHERE task_id = ?').bind(id));
                statements.push(db.prepare('INSERT INTO task_dependencies (task_id, prerequisite_id) SELECT ?, value FROM json_each(?)').bind(id, JSON.stringify(replacement)));
            }
            data.updated_at = new Date().toISOString();
            const entries = Object.entries(data).map(([key, value]) => [key, typeof value === 'boolean' ? Number(value) : value]);
            statements.push(db.prepare(`UPDATE tasks SET ${entries.map(([key]) => key + ' = ?').join(', ')} WHERE num = ? AND user_id = ? RETURNING *`)
                .bind(...entries.map(([, value]) => value), id, user.id));
            const results = await db.batch(statements);
            const links = await dependencies(db, user.id);
            return json(publicTask(results.at(-1).results[0], links.filter(d => d.task_id === id).map(d => d.prerequisite_id)));
        }
        if (method === 'DELETE') {
            const result = await db.prepare('DELETE FROM tasks WHERE num = ? AND user_id = ?').bind(id, user.id).run();
            if (!result.meta.changes) fail(404, 'Задача не найдена.');
            return new Response(null, {status: 204});
        }
        fail(405, 'Метод не поддерживается.');
    } catch (error) {
        const dependencyErrors = {
            dependency_invalid: 'Можно связывать только разные задачи своего аккаунта.',
            dependency_cycle: 'Эта связь создаст круг: задачи не могут зависеть друг от друга по цепочке.',
            dependency_blocked: 'Сначала выполни все предварительные задачи.',
            dependency_reopen: 'Сначала верни в работу выполненные задачи, которые зависят от этой.',
        };
        for (const [key, detail] of Object.entries(dependencyErrors)) {
            if (String(error.message).includes(key)) return json({detail}, 409);
        }
        return json({detail: error.status ? error.message : 'Сервис временно недоступен. Попробуй позже.'}, error.status || 503);
    }
}
