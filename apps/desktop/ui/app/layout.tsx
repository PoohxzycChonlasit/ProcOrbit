import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ProcOrbit · Process Explorer (Fixture)",
  description: "Local, read-only process snapshot fixture.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
