export interface Todo {
  id: string;
  title: string;
  completed: boolean;
  createdAt: string;
}

let nextId = 1;
const todos = new Map<string, Todo>();

export function listTodos(): Todo[] {
  return [...todos.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function createTodo(title: string): Todo {
  const todo: Todo = {
    id: String(nextId++),
    title,
    completed: false,
    createdAt: new Date().toISOString(),
  };
  todos.set(todo.id, todo);
  return todo;
}

export function updateTodo(
  id: string,
  patch: { title?: string; completed?: boolean }
): Todo | undefined {
  const todo = todos.get(id);
  if (!todo) return undefined;
  if (patch.title !== undefined) todo.title = patch.title;
  if (patch.completed !== undefined) todo.completed = patch.completed;
  return todo;
}

export function deleteTodo(id: string): boolean {
  return todos.delete(id);
}
