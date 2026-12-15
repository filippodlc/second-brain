import type { ReactNode } from "react";

export const metadata = {
  title: "Second Brain",
  description: "Knowledge base aziendale basata su OKF",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="it">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: "2rem", maxWidth: 720 }}>{children}</body>
    </html>
  );
}
