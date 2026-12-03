"use client";

import dynamic from "next/dynamic";

/**
 * The optional pages, each in its own lazily loaded chunk: a page switched off in .env.local
 * (lib/features) never renders its loader, so the browser never downloads its code. Still
 * server-rendered when on.
 */
const loading = () => <main className="exec-page"><p className="mi-note">Loading…</p></main>;
export const SentimentPage = dynamic(() => import("../app/operations/sentiment-page"), { loading });
export const OiDashboard = dynamic(() => import("./oi/oi-dashboard").then((module) => module.OiDashboard), { loading });
export const BacktestingPage = dynamic(() => import("../app/validation/backtesting-page"), { loading });
