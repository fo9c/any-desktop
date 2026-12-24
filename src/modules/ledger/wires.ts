// 虚线连线层（weak = 屏幕外提示，bk = 辅助绑定）：按 key 增量更新。新线从起点画向终点，去掉的线先淡出再删，已有的线只改位置（不跳变，DESIGN.md §8）。
export interface Spec {
  color: string;
  /** 次要连线（屏幕外提示）：更细更疏 */
  weak?: boolean;
  /** 辅助绑定：圆点虚线 + 空心端点，和主要绑定的短划虚线区分开 */
  backup?: boolean;
  /** 从终点往起点画（从右栏连向左边时用） */
  reverse?: boolean;
  from: [number, number];
  to: [number, number];
  /** 终点是别名的小圆环：线停在圆环边上，端点画成同样大小的环（辅助）或实心点（主要），和圆环重合 */
  toRing?: boolean;
}
const RING = 3;

interface Wire {
  g: SVGGElement;
  v: SVGPathElement;
  m: SVGPathElement;
  c: SVGCircleElement[];
}

const NS = "http://www.w3.org/2000/svg";
let seq = 0;

function pathOf({ from: [x1, y1], to: [tx, y2], toRing }: Spec) {
  const x2 = toRing ? tx - RING : tx;
  const dx = Math.max(24, (x2 - x1) * 0.5);
  return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
}

export class Wires {
  private map = new Map<string, Wire>();
  constructor(private svg: SVGSVGElement) {}

  sync(next: Map<string, Spec>) {
    for (const [k, w] of [...this.map]) {
      if (next.has(k)) continue;
      this.map.delete(k);
      w.g.classList.add("out");
      window.setTimeout(() => w.g.remove(), 200);
    }
    for (const [k, s] of next) {
      const w = this.map.get(k) ?? this.make(k, s);
      w.g.classList.toggle("weak", !!s.weak);
      w.g.classList.toggle("bk", !!s.backup);
      const d = pathOf(s);
      w.v.setAttribute("d", d);
      w.m.setAttribute("d", d);
      w.c[0].setAttribute("cx", String(s.from[0]));
      w.c[0].setAttribute("cy", String(s.from[1]));
      w.c[1].setAttribute("cx", String(s.to[0]));
      w.c[1].setAttribute("cy", String(s.to[1]));
      w.c[1].classList.toggle("ring", !!s.toRing);
      w.c[1].setAttribute("r", s.toRing ? String(RING - 0.75) : "2.5");
    }
  }

  private make(k: string, s: Spec): Wire {
    const id = `lgw${++seq}`;
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "lg-wire" + (s.weak ? " weak" : ""));
    g.innerHTML = `<mask id="${id}" maskUnits="userSpaceOnUse" x="-4000" y="-4000" width="12000" height="12000"><path class="m" pathLength="1" stroke-dasharray="1 1" stroke-dashoffset="${s.reverse ? -1 : 1}"/></mask>
      <path class="v" stroke="${s.color}" mask="url(#${id})"/><circle r="2.5" fill="${s.color}" stroke="${s.color}"/><circle r="2.5" fill="${s.color}" stroke="${s.color}"/>`;
    this.svg.appendChild(g);
    const w: Wire = { g, v: g.querySelector("path.v")!, m: g.querySelector("path.m")!, c: [...g.querySelectorAll("circle")] };
    this.map.set(k, w);
    requestAnimationFrame(() => requestAnimationFrame(() => (w.m.style.strokeDashoffset = "0")));
    return w;
  }
}
