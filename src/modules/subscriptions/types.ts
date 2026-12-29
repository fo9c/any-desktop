export interface Group {
  id: number;
  name: string;
  /** 分类色序号，对应 --series-N */
  color: number;
  sort: number;
}

export interface Sub {
  id: number;
  group_id: number;
  name: string;
  domain: string;
  logo: string | null;
  amount: number;
  currency: string;
  /** 周期（月）：1 / 3 / 12 */
  cycle: number;
  start_date: string;
  /** 当前这一期的到期日；勾选「已续费」后才往后推 */
  due_date: string;
  created_ts: number;
  /** 是否已作废（封号/不再续约）：不计费、不提醒，保留历史记录 */
  voided?: boolean;
  voided_ts?: number | null;
}

export interface Payment {
  id: number;
  sub_id: number;
  paid_ts: number;
  /** 这一笔付的是哪一期（付之前的到期日） */
  due_date: string;
  amount: number;
  currency: string;
}

export interface Snapshot {
  groups: Group[];
  subs: Sub[];
  payments: unknown[];
}

export interface Rates {
  ts: number;
  rates: Record<string, number>;
}
