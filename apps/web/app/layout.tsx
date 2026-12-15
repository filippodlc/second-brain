import Link from "next/link";
import type { ReactNode } from "react";
import { Notifications } from "../components/Notifications.tsx";
import { devSession } from "../lib/session.ts";
import "./globals.css";

export const metadata = {
  title: "Second Brain",
  description: "Knowledge base aziendale basata su OKF",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await devSession();
  return (
    <html lang="it">
      <body>
        <header className="top">
          <Link href="/" className="brand">
            Second Brain
          </Link>
          {session && (
            <nav>
              <Link href="/">Chat</Link>
              <Link href="/revisione">Revisione</Link>
              <Link href="/space">Space</Link>
              <Notifications />
              <Link href="/accesso" className="muted small">
                Cambia utente
              </Link>
            </nav>
          )}
        </header>
        <main className="page">{children}</main>
      </body>
    </html>
  );
}
