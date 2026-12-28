import { createElement } from "react";
import {
  Activity,
  ArrowLeftRight,
  Scissors,
  ScanText,
  ImageDown,
  AtSign,
  Box,
  CreditCard,
  Download,
  Film,
  Tv,
  Gauge,
  Globe,
  Image,
  KeyRound,
  Layers,
  MessageCircleQuestion,
  Radio,
  Send,
  Server,
  Star,
  Terminal,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";

/** 模块可用的 lucide 图标（按名字查）。新增图标在这里登记，避免把整个图标库打进包。 */
const registry: Record<string, LucideIcon> = { Activity, ArrowLeftRight, Scissors, ScanText, ImageDown, AtSign, Box, CreditCard, Download, Film, Gauge, Globe, Image, KeyRound, Layers, MessageCircleQuestion, Radio, Send, Server, Star, Terminal, Tv };

export function iconByName(name: string): LucideIcon {
  return registry[name] ?? Box;
}

export default function Icon({ name, ...props }: { name: string } & LucideProps) {
  return createElement(iconByName(name), props);
}
