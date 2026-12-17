import type { Metadata } from "next";
import { HistoryClient } from "./HistoryClient";

export const metadata: Metadata = {
  title: "Previous sessions – Voice Assistant",
};

export default function HistoryPage() {
  return <HistoryClient />;
}
