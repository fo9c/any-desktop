// 内置模块注册：每个内置模块一个文件夹（src/modules/<id>/manifest.ts，custom 模块另有 View.tsx）。
import type { ComponentType } from "react";
import type { ModuleDef } from "./types";

import subscriptions from "../modules/subscriptions/manifest";
import SubscriptionsView from "../modules/subscriptions/View";
import license from "../modules/license/manifest";
import LicenseView from "../modules/license/View";
import collector from "../modules/collector/manifest";
import CollectorView from "../modules/collector/View";
import netwatch from "../modules/netwatch/manifest";
import NetwatchView from "../modules/netwatch/View";
import ledger from "../modules/ledger/manifest";
import LedgerView from "../modules/ledger/View";
import fx from "../modules/fx/manifest";
import FxView from "../modules/fx/View";
import image from "../modules/image/manifest";
import ImageView from "../modules/image/View";
import quickAsk from "../modules/quick-ask/manifest";
import QuickAskView from "../modules/quick-ask/View";
import lan from "../modules/lan/manifest";
import LanView from "../modules/lan/View";
import lanTransfer from "../modules/lan-transfer/manifest";
import LanTransferView from "../modules/lan-transfer/View";
import lanSync from "../modules/lan-sync/manifest";
import LanSyncView from "../modules/lan-sync/View";

export const builtinModules: ModuleDef[] = [
  subscriptions,
  ledger,
  collector,
  image,
  fx,
  lan,
  lanTransfer,
  lanSync,
  license,
  quickAsk,
  netwatch,
];

/** 首页：侧边栏第一项、启动时打开的页面（智能体） */
export const HOME_ID = "quick-ask";

/** custom 模块的界面。 */
export const customViews: Record<string, ComponentType<{ module: ModuleDef }>> = {
  subscriptions: SubscriptionsView,
  ledger: LedgerView,
  license: LicenseView,
  collector: CollectorView,
  "quick-ask": QuickAskView,
  netwatch: NetwatchView,
  image: ImageView,
  fx: FxView,
  lan: LanView,
  "lan-transfer": LanTransferView,
  "lan-sync": LanSyncView,
};

/** 内置模块是静态常量，不经过 Rust，避免与启动同步产生竞态。 */
export function useModules(): ModuleDef[] {
  return builtinModules;
}
