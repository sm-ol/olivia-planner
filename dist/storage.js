'use strict';

// A separate storage adapter keeps the static website independent of Python.
class OliviaStorage {
    constructor(storage) {
        this.storage = storage;
        this.key = 'olivia.tasks.v1';
    }

    read() {
        const raw = this.storage.getItem(this.key);
        if (raw === null) return {nextId: 1, tasks: []};
        const data = JSON.parse(raw);
        if (!Array.isArray(data.tasks) || !Number.isSafeInteger(data.nextId)) {
            throw new Error('Не удалось прочитать сохранённые задачи. Данные не изменены.');
        }
        return data;
    }

    request(path = '', options = {}) {
        const state = this.read();
        const method = options.method || 'GET';
        const id = Number(path.slice(1));
        const index = state.tasks.findIndex(task => task.num === id);
        if (method === 'GET') {
            const rank = {high: 0, medium: 1, low: 2};
            return state.tasks.sort((a, b) => Number(a.completed) - Number(b.completed)
                || rank[a.priority] - rank[b.priority]
                || (a.due_date || '9999-99-99').localeCompare(b.due_date || '9999-99-99')
                || b.num - a.num);
        }
        if (method !== 'POST' && index < 0) throw new Error('Задача уже удалена. Обнови страницу.');
        const data = options.body ? JSON.parse(options.body) : {};
        const now = new Date().toISOString();
        let result = null;
        if (method === 'POST' || method === 'PATCH') {
            if (method === 'POST' || Object.hasOwn(data, 'text')) {
                if (typeof data.text !== 'string' || !data.text.trim() || [...data.text.trim()].length > 200) {
                    throw new Error('Название задачи должно содержать от 1 до 200 символов.');
                }
                data.text = data.text.trim();
            }
            if (Object.hasOwn(data, 'description') && (typeof data.description !== 'string' || [...data.description].length > 3000)) {
                throw new Error('Заметки должны содержать не более 3000 символов.');
            }
            if (Object.hasOwn(data, 'priority') && !['low', 'medium', 'high'].includes(data.priority)) {
                throw new Error('Выбери срочность задачи.');
            }
            if (data.due_date != null && (!/^\d{4}-\d{2}-\d{2}$/.test(data.due_date)
                || data.due_date.startsWith('0000') || !Number.isFinite(Date.parse(data.due_date))
                || new Date(data.due_date).toISOString().slice(0, 10) !== data.due_date)) {
                throw new Error('Укажи корректную дату.');
            }
            if (Object.hasOwn(data, 'completed') && typeof data.completed !== 'boolean') {
                throw new Error('Некорректный статус задачи.');
            }
            const fields = Object.fromEntries(Object.entries(data).filter(([key]) =>
                ['text', 'description', 'priority', 'due_date', 'completed'].includes(key)));
            if (method === 'POST') {
                result = {description: '', priority: 'medium', due_date: null, ...fields,
                    num: state.nextId++, completed: false, created_at: now, updated_at: now};
                state.tasks.push(result);
            } else {
                result = {...state.tasks[index], ...fields, updated_at: now};
                state.tasks[index] = result;
            }
        } else if (method === 'DELETE') {
            state.tasks.splice(index, 1);
        } else {
            throw new Error('Операция не поддерживается.');
        }
        try {
            this.storage.setItem(this.key, JSON.stringify(state));
        } catch {
            throw new Error('Браузер не смог сохранить задачу. Проверь доступ к хранилищу и свободное место.');
        }
        return result;
    }
}
