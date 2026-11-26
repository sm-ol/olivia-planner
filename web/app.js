'use strict';
const $ = (selector) => document.querySelector(selector);
const labels = {low:'Не срочно', medium:'Средняя срочность', high:'Очень срочно'};
const titles = {all:'Все задачи', today:'На сегодня', upcoming:'Предстоящие', overdue:'Просроченные', done:'Выполненные'};
let tasks = [], view = 'all', editing = null, busy = false;
let currentAccount = null;
let registerMode = false;
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const formatDate = (value) => new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',year:'numeric'}).format(new Date(`${value}T12:00:00`));
$('#today').textContent = new Intl.DateTimeFormat('ru',{day:'numeric',month:'long',weekday:'long'}).format(new Date());
function message(text) { $('#message').textContent = text; $('#message').hidden = !text; }
async function api(path='', options={}) {
  const response = await fetch('/api/v1/tasks'+path, {...options, headers:{'Content-Type':'application/json'}});
  if (!response.ok) {
    if (response.status === 401) { showLogin(); throw new Error('Сессия завершена. Войди снова.'); }
    let text = 'Не удалось сохранить изменения. Попробуй ещё раз.';
    if (response.status === 422) text = 'Проверь поля: название — 1–200 символов, заметки — до 3000, дата — корректная.';
    if (response.status === 404) text = 'Задача уже удалена. Обнови страницу.';
    if (response.status === 409 || response.status === 422) {
      const error = await response.json().catch(() => ({}));
      if (typeof error.detail === 'string') text = error.detail;
    }
    throw new Error(text);
  }
  return response.status === 204 ? null : response.json();
}
async function load() { tasks = await api(); render(); refreshDependencies(); }
function selectedDependencies() {
  return [...document.querySelectorAll('#dependency-options input:checked')].map(input => Number(input.value));
}
function refreshDependencies(selected = selectedDependencies()) {
  const container = $('#dependency-options');
  container.replaceChildren();
  const excluded = new Set(editing === null ? [] : [editing]);
  // A task cannot depend on any task that already depends on it, directly or indirectly.
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (!excluded.has(task.num) && (task.depends_on || []).some(id => excluded.has(id))) {
        excluded.add(task.num); changed = true;
      }
    }
  }
  for (const task of tasks.filter(task => !excluded.has(task.num))) {
    const label = document.createElement('label'); label.className = 'dependency-option';
    const input = document.createElement('input'); input.type = 'checkbox'; input.value = task.num;
    input.checked = selected.includes(task.num);
    const text = document.createElement('span'); text.textContent = `${task.completed ? '✓ ' : ''}${task.text}`;
    label.append(input, text); container.append(label);
  }
  if (!container.childElementCount) container.textContent = 'Пока нет подходящих задач. Сначала добавь предварительную задачу.';
}
function jumpToTask(id) {
  view = 'all'; $('#search').value = ''; $('#priority-filter').value = ''; $('#status-filter').value = '';
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === 'all'));
  render();
  const card = document.getElementById('task-' + id);
  if (card) {
    card.focus({preventScroll: true});
    card.scrollIntoView({block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
  }
}
function resetForm() {
  editing = null; $('#task-form').reset(); $('#form-title').textContent='Новая задача';
  $('#submit').textContent='＋ Добавить задачу'; $('#cancel').hidden=true;
  refreshDependencies([]);
}
function edit(task) {
  editing=task.num;
  refreshDependencies(task.depends_on || []);
  for(const key of ['text','description','priority','due_date']) $('#'+key).value=task[key] ?? '';
  $('#form-title').textContent='Редактирование'; $('#submit').textContent='Сохранить изменения'; $('#cancel').hidden=false;
  $('#text').focus(); $('#task-form').scrollIntoView({behavior:'smooth',block:'center'});
}
async function mutate(action, success) {
  if(busy) return;
  busy=true; $('#submit').disabled=true; message('');
  try { await action(); await load(); message(success); }
  catch(error) { message(error.message || 'Нет связи с сервером. Попробуй ещё раз.'); render(); }
  finally { busy=false; $('#submit').disabled=false; }
}
function render() {
  const done=tasks.filter(t=>t.completed).length, percent=tasks.length ? Math.round(done/tasks.length*100) : 0;
  $('#total').textContent=tasks.length; $('#pending').textContent=tasks.length-done; $('#done').textContent=done;
  $('#percent').textContent=percent+'%'; $('#progress').value=percent; $('#progress').textContent=percent+'%';
  const day=localDay(), q=$('#search').value.trim().toLocaleLowerCase('ru'), priority=$('#priority-filter').value, status=$('#status-filter').value;
  const filtered=tasks.filter(t=>{
    if(priority && t.priority!==priority) return false;
    if(status==='done' && !t.completed || status==='pending' && t.completed) return false;
    if(q && !(t.text+' '+t.description).toLocaleLowerCase('ru').includes(q)) return false;
    if(view==='done') return t.completed;
    if(view==='today') return t.due_date===day && !t.completed;
    if(view==='upcoming') return t.due_date>day && !t.completed;
    if(view==='overdue') return t.due_date && t.due_date<day && !t.completed;
    return true;
  });
  $('#list-title').textContent=titles[view]; $('#count').textContent=filtered.length;
  const list=$('#task-list'); list.replaceChildren();
  if(!filtered.length) {
    const empty=document.createElement('div'); empty.className='empty';
    const icon=document.createElement('strong'); icon.textContent='✿'; empty.append(icon);
    empty.append(document.createTextNode(tasks.length ? 'Здесь пока нет задач. Измени фильтры или добавь новый план.' : 'Здесь начнутся твои планы. Добавь первую задачу — и сделай шаг к важному.'));
    list.append(empty);
  }
  for(const task of filtered) {
    const node=$('#task-template').content.firstElementChild.cloneNode(true);
    node.id = 'task-' + task.num; node.tabIndex = -1;
    node.classList.toggle('completed',task.completed);
    node.querySelector('h3').textContent=task.text;
    node.querySelector('.description').textContent=task.description;
    const badge=node.querySelector('.badge'); badge.textContent=labels[task.priority]; badge.classList.add(task.priority);
    const due=node.querySelector('.due');
    due.textContent=task.completed ? '✓ Выполнена' : task.due_date ? '◷ '+formatDate(task.due_date) : 'Без срока';
    if(!task.completed && task.due_date && task.due_date<day){ due.classList.add('overdue'); due.textContent+=' · Просрочена'; }
    const check=node.querySelector('.check'); check.checked=task.completed;
    const prerequisites = (task.depends_on || []).map(id => tasks.find(t => t.num === id)).filter(Boolean);
    const waiting = prerequisites.filter(t => !t.completed);
    const dependents = tasks.filter(t => (t.depends_on || []).includes(task.num));
    if (prerequisites.length || dependents.length) {
      const links = document.createElement('div'); links.className = 'task-links';
      for (const [caption, related] of [['Сначала: ', prerequisites], ['Затем: ', dependents]]) {
        if (!related.length) continue;
        const row = document.createElement('div'); row.append(document.createTextNode(caption));
        for (const relatedTask of related) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'task-link';
          button.textContent = (relatedTask.completed ? '✓ ' : '') + relatedTask.text;
          button.addEventListener('click', () => jumpToTask(relatedTask.num)); row.append(button);
        }
        links.append(row);
      }
      if (waiting.length) {
        const hint = document.createElement('p'); hint.className = 'dependency-waiting'; hint.id = 'waiting-' + task.num;
        hint.textContent = 'Ожидает предварительные задачи: ' + waiting.length;
        links.append(hint); check.setAttribute('aria-describedby', hint.id);
      }
      node.querySelector('.task-content').append(links);
    }
    check.disabled = !task.completed && waiting.length > 0;
    node.classList.toggle('blocked', check.disabled);
    check.setAttribute('aria-label',(task.completed?'Вернуть в работу: ':'Выполнить: ')+task.text);
    check.addEventListener('change',()=>{ if(busy){check.checked=task.completed;return;} mutate(()=>api('/'+task.num,{method:'PATCH',body:JSON.stringify({completed:check.checked})}),'Статус обновлён'); });
    node.querySelector('.edit').setAttribute('aria-label','Редактировать: '+task.text);
    node.querySelector('.edit').addEventListener('click',()=>{if(!busy)edit(task);});
    node.querySelector('.delete').setAttribute('aria-label','Удалить: '+task.text);
    node.querySelector('.delete').addEventListener('click',()=>{
      const note = dependents.length ? ' Связи с зависимыми задачами будут сняты; сами задачи останутся.' : '';
      if(!busy && confirm('Удалить задачу «'+task.text+'»?' + note)) mutate(async()=>{await api('/'+task.num,{method:'DELETE'});if(editing===task.num)resetForm();},'Задача удалена');
    });
    list.append(node);
  }
}
$('#task-form').addEventListener('submit',event=>{
  event.preventDefault(); if(busy)return;
  const text=$('#text').value.trim();
  if(!text){message('Напиши название задачи — одних пробелов недостаточно.');$('#text').focus();return;}
  const data={text,description:$('#description').value.trim(),priority:$('#priority').value,due_date:$('#due_date').value||null,depends_on:selectedDependencies()};
  const id=editing;
  mutate(async()=>{
    await api(id===null?'':'/'+id,{method:id===null?'POST':'PATCH',body:JSON.stringify(data)});
    resetForm();
    if (id === null) {
      view = 'all'; $('#search').value = ''; $('#priority-filter').value = ''; $('#status-filter').value = '';
      document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === 'all'));
    }
  },id===null?'Задача добавлена. Всё получится!':'Изменения сохранены');
});
$('#cancel').addEventListener('click',()=>{if(!busy)resetForm();});
for(const selector of ['#search','#priority-filter','#status-filter']) $(selector).addEventListener('input',render);
document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>{
  view=button.dataset.view; $('#status-filter').value='';
  document.querySelectorAll('[data-view]').forEach(b=>{b.classList.toggle('active',b===button);b.setAttribute('aria-pressed',String(b===button));}); render();
  if (window.matchMedia('(max-width: 900px)').matches) {
    $('.tasks').scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      block: 'start',
    });
  }
}));
async function initialize() {
  try {
    const response = await fetch('/api/auth/me');
    if (response.status === 401) { showLogin(); return; }
    if (!response.ok) throw new Error('Не удалось проверить вход. Попробуй позже.');
    await signedIn((await response.json()).user);
  } catch (error) {
    showLogin();
    $('#auth-message').textContent = error.message;
  } finally {
    $('#auth-submit').disabled = false;
  }
}

function showLogin() {
  currentAccount = null; tasks = []; editing = null;
  $('#planner').hidden = true; $('#auth-screen').hidden = false;
  $('#task-list').replaceChildren(); $('#auth-message').textContent = '';
  $('#password').value = ''; $('#password-repeat').value = '';
  $('#task-form').reset();
}

async function signedIn(user) {
  currentAccount = user;
  $('#account-name').textContent = '@' + user.username;
  $('#password').value = ''; $('#password-repeat').value = '';
  view = 'all'; $('#search').value = ''; $('#priority-filter').value = ''; $('#status-filter').value = '';
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === 'all'));
  resetForm(); message('');
  await load();
  $('#auth-screen').hidden = true; $('#planner').hidden = false;
}

$('#auth-toggle').addEventListener('click', () => {
  registerMode = !registerMode;
  $('#auth-title').textContent = registerMode ? 'Создать аккаунт' : 'Вход в аккаунт';
  $('#auth-submit').textContent = registerMode ? 'Зарегистрироваться' : 'Войти';
  $('#auth-toggle').textContent = registerMode ? 'Уже есть аккаунт? Войти' : 'Нет аккаунта? Зарегистрироваться';
  $('#password').autocomplete = registerMode ? 'new-password' : 'current-password';
  $('#password-repeat').hidden = !registerMode; $('#password-repeat').required = registerMode;
  $('#repeat-label').hidden = !registerMode; $('#recovery-note').hidden = !registerMode;
  $('#auth-message').textContent = ''; $('#password-repeat').value = '';
});

$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('#auth-submit').disabled) return;
  if (registerMode && $('#password').value !== $('#password-repeat').value) {
    $('#auth-message').textContent = 'Пароли не совпадают.'; return;
  }
  $('#auth-submit').disabled = true; $('#auth-toggle').disabled = true;
  $('#auth-message').textContent = registerMode ? 'Создаём аккаунт…' : 'Входим…';
  try {
    const response = await fetch('/api/auth/' + (registerMode ? 'register' : 'login'), {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({username: $('#username').value.trim(), password: $('#password').value}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || 'Не удалось войти. Попробуй позже.');
    await signedIn(data.user);
  } catch (error) {
    $('#auth-message').textContent = error.message || 'Нет связи. Попробуй ещё раз.';
  } finally {
    $('#auth-submit').disabled = false; $('#auth-toggle').disabled = false;
  }
});

$('#logout').addEventListener('click', async () => {
  if (busy) return;
  $('#logout').disabled = true;
  try {
    const response = await fetch('/api/auth/logout', {method: 'POST'});
    if (!response.ok) throw new Error('Не удалось выйти. Попробуй ещё раз.');
    showLogin();
  } catch (error) { message(error.message); }
  finally { $('#logout').disabled = false; }
});
let deletingAccount = false;
const deleteDialog = $('#delete-account-dialog');
$('#delete-account').addEventListener('click', () => {
  if (busy || $('#logout').disabled) return;
  $('#delete-account-form').reset();
  $('#delete-account-message').textContent = '';
  deleteDialog.showModal();
});
$('#delete-account-cancel').addEventListener('click', () => {
  if (!deletingAccount) deleteDialog.close();
});
deleteDialog.addEventListener('cancel', event => {
  if (deletingAccount) event.preventDefault();
});
deleteDialog.addEventListener('close', () => $('#delete-account-form').reset());
$('#delete-account-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (deletingAccount || busy) return;
  deletingAccount = true; busy = true;
  $('#delete-account-confirm').disabled = true;
  $('#delete-account-cancel').disabled = true;
  $('#delete-account-message').textContent = 'Удаляем аккаунт…';
  try {
    const response = await fetch('/api/auth/account', {
      method: 'DELETE', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({password: $('#delete-account-password').value, confirm: true}),
    });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401) { deleteDialog.close(); showLogin(); $('#auth-message').textContent = data.detail; return; }
      throw new Error(data.detail || 'Не удалось удалить аккаунт. Попробуй ещё раз.');
    }
    deleteDialog.close(); showLogin(); $('#username').value = '';
    $('#auth-message').textContent = 'Аккаунт и все его задачи удалены.';
  } catch (error) {
    $('#delete-account-message').textContent = error.message || 'Нет связи с сервером. Попробуй ещё раз.';
  } finally {
    deletingAccount = false; busy = false;
    $('#delete-account-confirm').disabled = false;
    $('#delete-account-cancel').disabled = false;
    $('#delete-account-password').value = '';
  }
});
initialize();
