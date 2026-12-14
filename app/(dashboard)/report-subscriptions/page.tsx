import type { Metadata } from "next";
import { ReportSubscriptionsClient } from "./client";

export const metadata: Metadata = { title: "报告订阅" };

export default function ReportSubscriptionsPage() {
  return <ReportSubscriptionsClient />;
}
