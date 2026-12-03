import type { Metadata } from "next";
import "./globals.css";
import { AppNav } from "../components/app-nav";
import { disabledHrefs } from "../lib/features";

export const metadata: Metadata = {
  title: "TradePulse AI",
  description: "Risk-controlled market intelligence for Indian markets.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        {/* Pages switched off in .env.local (FEATURE_SENTIMENT / FEATURE_OI_ANALYSIS / FEATURE_BACKTESTING=off) are not linked. */}
        <AppNav hidden={disabledHrefs()} />
        {children}
      </body>
    </html>
  );
}