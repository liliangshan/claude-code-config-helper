/** @file Button-based route choice behavior without network, real credentials or a VS Code window. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

/** Execute the real isolated choice renderer with minimal element state and focus tracking. */
function fixture(value: string) {
  const source = readFileSync(resolve(__dirname, "../../../media/chat/remoteOffice.js"), "utf8");
  const start = source.indexOf("        function choiceField(field, value, onSelect) {");
  const end = source.indexOf("        /** Render bounded fields and route buttons", start);
  assert.ok(start >= 0 && end > start);
  const elements: any[] = [];
  let focused: any;
  /** Provide only DOM operations used by the route renderer, exposing unexpected behavior as a test failure. */
  function node(tag: string, className = "", text = ""): any {
    const element: any = { tag, className, text, children: [], attributes: {},
      append(...children: any[]) { this.children.push(...children); },
      setAttribute(key: string, value: string) { this.attributes[key] = value; },
      focus() { focused = this; },
    };
    elements.push(element);
    return element;
  }
  const render = runInNewContext(source.slice(start, end) + "\nchoiceField;", { node });
  const selected: string[] = [];
  render({ key: "route", label: "访问线路", choices: [{ value: "cn", label: "中国大陆" }, { value: "global", label: "非中国大陆" }] }, value, (route: string) => selected.push(route));
  return { elements, selected, input: elements.find(element => element.tag === "input"), buttons: elements.filter(element => element.tag === "button"), focused: () => focused };
}

/** Host default selects exactly one real button and no dropdown or editable URL is rendered. */
test("route choices render as mutually exclusive buttons with the host default", () => {
  for (const value of ["cn", "global"]) {
    const { elements, input, buttons } = fixture(value);
    assert.equal(elements.some(element => element.tag === "select"), false);
    assert.equal(input.name, "route"); assert.equal(input.type, "hidden"); assert.equal(input.value, value);
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(button => button.type === "button" && button.attributes.role === "radio"));
    assert.equal(buttons.filter(button => button.attributes["aria-checked"] === "true").length, 1);
    assert.equal(buttons[value === "cn" ? 0 : 1].tabIndex, 0);
    assert.equal(elements.find(element => element.attributes.role === "radiogroup").attributes["aria-label"], "访问线路");
  }
});

/** Pointer changes update only form selection and never send a host message or submit credentials. */
test("route button clicks update selected state without submitting the form", () => {
  const { input, buttons, selected } = fixture("cn");
  assert.deepEqual(selected, ["cn"]);
  buttons[1].onclick();
  assert.equal(input.value, "global"); assert.equal(buttons[0].attributes["aria-checked"], "false");
  assert.equal(buttons[1].attributes["aria-checked"], "true");
  buttons[0].onclick(); assert.equal(input.value, "cn");
  assert.equal(buttons[0].tabIndex, 0); assert.equal(buttons[1].tabIndex, -1);
  assert.deepEqual(selected, ["cn", "global", "cn"]);
});

/** Arrow/Home/End navigation moves selection and focus together; other keys retain native button behavior. */
test("route button keyboard selection wraps and preserves one tab stop", () => {
  const { input, buttons, focused } = fixture("global");
  let prevented = 0;
  for (const [index, key, expected] of [[1, "ArrowRight", 0], [0, "ArrowLeft", 1], [1, "Home", 0], [0, "End", 1]] as const) {
    buttons[index].onkeydown({ key, preventDefault() { prevented++; } });
    assert.equal(input.value, expected === 0 ? "cn" : "global");
    assert.equal(focused(), buttons[expected]);
  }
  buttons[1].onkeydown({ key: "Tab", preventDefault() { assert.fail("Tab must keep native focus behavior"); } });
  assert.equal(prevented, 4);
});
