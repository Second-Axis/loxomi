import { listTodos, createTodo, updateTodo, deleteTodo } from "./todos";

const PORT = Number(process.env.PORT) || 4000;

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method;

    // Permit frontend to talk to this API
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
    };

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (pathname === "/todos" && method === "GET") {
      return new Response(JSON.stringify(listTodos()), { headers });
    }

    if (pathname === "/todos" && method === "POST") {
      try {
        const body = await req.json();
        if (!body.title || typeof body.title !== "string") {
          return new Response(JSON.stringify({ error: "title is required" }), { status: 400, headers });
        }
        const todo = createTodo(body.title);
        return new Response(JSON.stringify(todo), { status: 201, headers });
      } catch {
        return new Response(JSON.stringify({ error: "invalid JSON" }), { status: 400, headers });
      }
    }

    const match = pathname.match(/^\/todos\/(.+)$/);
    if (match?.[1]) {
      const id = match[1];

      if (method === "PATCH") {
        try {
          const body = await req.json();
          const todo = updateTodo(id, body);
          if (!todo) {
            return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers });
          }
          return new Response(JSON.stringify(todo), { headers });
        } catch {
          return new Response(JSON.stringify({ error: "invalid JSON" }), { status: 400, headers });
        }
      }

      if (method === "DELETE") {
        const deleted = deleteTodo(id);
        if (!deleted) {
          return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers });
        }
        return new Response(null, { status: 204, headers });
      }
    }

    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers });
  },
});

console.log(`Todo API listening on http://localhost:${server.port}`);
