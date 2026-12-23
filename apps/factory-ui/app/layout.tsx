import "@mantine/core/styles.layer.css";
import "./globals.css";
// Tailwind theme + utilities for the Queue board (no preflight). Imported here, not from
// app/tasks, so the hosted relay bundle (Bun, no Tailwind) never sees it.
import "./tasks/board.css";
import { UIProvider } from "./ui";

export const metadata = {
  title: "Loxomi · Software Factory",
  description: "Manage local projects and work with your agents.",
  icons: {
    icon: [
      { url: "/loxomi-l-black.png", type: "image/png" },
      { url: "/loxomi-l-white.png", type: "image/png", media: "(prefers-color-scheme: dark)" },
    ],
  },
  robots: { index: false, follow: false },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body><UIProvider>{children}</UIProvider></body></html>;
}
