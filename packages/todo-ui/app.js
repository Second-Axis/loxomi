const API = "http://localhost:4000/todos";

const todoList = document.getElementById("todo-list");
const emptyMsg = document.getElementById("empty-msg");
const addForm = document.getElementById("add-form");
const input = document.getElementById("new-todo-input");
const filtersEl = document.getElementById("filters");

let todos = [];
let filter = "all";

async function fetchTodos() {
  const res = await fetch(API);
  todos = await res.json();
  render();
}

function render() {
  todoList.innerHTML = "";
  const filtered = todos.filter(t => {
    if (filter === "active") return !t.completed;
    if (filter === "completed") return t.completed;
    return true;
  });

  emptyMsg.style.display = filtered.length === 0 ? "block" : "none";

  for (const todo of filtered) {
    const li = document.createElement("li");
    li.className = "todo-item" + (todo.completed ? " completed" : "");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = todo.completed;
    checkbox.addEventListener("change", () => toggleTodo(todo));

    const span = document.createElement("span");
    span.className = "title";
    span.textContent = todo.title;

    const del = document.createElement("button");
    del.className = "delete-btn";
    del.textContent = "x";
    del.addEventListener("click", () => deleteTodo(todo));

    li.append(checkbox, span, del);
    todoList.appendChild(li);
  }
}

addForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = input.value.trim();
  if (!title) return;

  await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  input.value = "";
  await fetchTodos();
});

async function toggleTodo(todo) {
  await fetch(`${API}/${todo.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ completed: !todo.completed }),
  });
  await fetchTodos();
}

async function deleteTodo(todo) {
  await fetch(`${API}/${todo.id}`, { method: "DELETE" });
  await fetchTodos();
}

filtersEl.addEventListener("click", (e) => {
  if (e.target.tagName !== "BUTTON") return;
  filter = e.target.dataset.filter;
  filtersEl.querySelectorAll("button").forEach(b => b.classList.toggle("active", b === e.target));
  render();
});

fetchTodos();
