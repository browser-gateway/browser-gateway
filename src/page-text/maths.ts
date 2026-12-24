import { findAll, squash, type Element, type Node } from "./tree.js";

function tex(node: Node): string {
  if (typeof node === "string") return squash(node).trim();
  if (node.tag === "annotation" || node.tag === "annotation-xml") return "";
  const parts = node.children.map(tex);
  const [a = "", b = "", c = ""] = parts.filter((_, i) => typeof node.children[i] !== "string");
  const all = parts.filter(Boolean).join(" ");
  switch (node.tag) {
    case "mfrac":
      return `\\frac{${a}}{${b}}`;
    case "msup":
    case "mover":
      return `${a}^{${b}}`;
    case "msub":
    case "munder":
      return `${a}_{${b}}`;
    case "msubsup":
    case "munderover":
      return `${a}_{${b}}^{${c}}`;
    case "msqrt":
      return `\\sqrt{${all}}`;
    case "mroot":
      return `\\sqrt[${b}]{${a}}`;
    default:
      return all;
  }
}

/** A formula as TeX between dollar signs: the page's own TeX when it carries it, else built from the formula's parts. */
export function formula(math: Element): string {
  const own = findAll(math, (e) => e.tag === "annotation" && e.attrs["encoding"] === "application/x-tex")[0];
  const source = squash((own ? own.children.filter((c) => typeof c === "string").join("") : math.attrs["alttext"]) ?? "").trim() || tex(math);
  const plain = /^\{\\displaystyle ([\s\S]*)\}$/.exec(source)?.[1] ?? source;
  const mark = math.attrs["display"] === "block" ? "$$" : "$";
  return plain ? `${mark}${plain}${mark}` : "";
}
