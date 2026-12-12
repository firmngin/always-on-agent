var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js
var FifoQueue = class {
  static {
    __name(this, "FifoQueue");
  }
  incoming = [];
  outgoing = [];
  get length() {
    return this.incoming.length + this.outgoing.length;
  }
  enqueue(value) {
    this.incoming.push(value);
  }
  dequeue() {
    if (this.outgoing.length === 0) {
      while (this.incoming.length > 0) {
        this.outgoing.push(this.incoming.pop());
      }
    }
    return this.outgoing.pop();
  }
};
var EventStream = class {
  static {
    __name(this, "EventStream");
  }
  queue = new FifoQueue();
  waiting = new FifoQueue();
  done = false;
  finalResultPromise;
  resolveFinalResult;
  isComplete;
  extractResult;
  constructor(isComplete, extractResult) {
    this.isComplete = isComplete;
    this.extractResult = extractResult;
    this.finalResultPromise = new Promise((resolve) => {
      this.resolveFinalResult = resolve;
    });
  }
  push(event) {
    if (this.done)
      return;
    if (this.isComplete(event)) {
      this.done = true;
      this.resolveFinalResult(this.extractResult(event));
    }
    const waiter = this.waiting.dequeue();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.enqueue(event);
    }
  }
  end(result) {
    this.done = true;
    if (result !== void 0) {
      this.resolveFinalResult(result);
    }
    while (this.waiting.length > 0) {
      const waiter = this.waiting.dequeue();
      waiter({ value: void 0, done: true });
    }
  }
  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.dequeue();
      } else if (this.done) {
        return;
      } else {
        const result = await new Promise((resolve) => this.waiting.enqueue(resolve));
        if (result.done)
          return;
        yield result.value;
      }
    }
  }
  result() {
    return this.finalResultPromise;
  }
};
var AssistantMessageEventStream = class extends EventStream {
  static {
    __name(this, "AssistantMessageEventStream");
  }
  #startedAt = Date.now();
  #startedAtMonotonic = performance.now();
  constructor() {
    super((event) => event.type === "done" || event.type === "error", (event) => {
      if (event.type === "done") {
        return event.message;
      } else if (event.type === "error") {
        return event.error;
      }
      throw new Error("Unexpected event type for final result");
    });
  }
  push(event) {
    if (event.type === "done")
      this.#time(event.message);
    else if (event.type === "error")
      this.#time(event.error);
    super.push(event);
  }
  end(result) {
    if (result !== void 0)
      this.#time(result);
    super.end(result);
  }
  #time(message) {
    if (this.done || message.durationMs !== void 0 || message.timestamp < this.#startedAt)
      return;
    message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
  }
};
function createAssistantMessageEventStream() {
  return new AssistantMessageEventStream();
}
__name(createAssistantMessageEventStream, "createAssistantMessageEventStream");

// node_modules/@earendil-works/pi-ai/dist/utils/text.js
function contentText(content, separator = "\n") {
  if (typeof content === "string")
    return content;
  return content.filter((block) => block.type === "text").map((block) => block.text).join(separator);
}
__name(contentText, "contentText");

// node_modules/@earendil-works/pi-ai/dist/utils/identity.js
var PI_ATTRIBUTION = { name: "pi", url: "https://pi.dev", categories: ["cli-agent"] };
function mergeClientIdentity(...sources) {
  let merged;
  for (const source of sources) {
    if (!source)
      continue;
    merged = { ...merged };
    if (source.userAgent !== void 0)
      merged.userAgent = source.userAgent;
    if (source.attribution !== void 0)
      merged.attribution = source.attribution;
    if (source.version !== void 0)
      merged.version = source.version;
  }
  return merged;
}
__name(mergeClientIdentity, "mergeClientIdentity");

// node_modules/@earendil-works/pi-ai/dist/utils/transcript.js
function createInitialSystemMessage(systemPrompt, tools) {
  const hasSystemPrompt = systemPrompt !== void 0 && systemPrompt.length > 0;
  const hasTools = tools !== void 0 && tools.length > 0;
  if (!hasSystemPrompt && !hasTools)
    return void 0;
  return {
    role: "system",
    content: systemPrompt ?? "",
    ...hasTools ? { toolsAdded: tools } : {},
    timestamp: 0
  };
}
__name(createInitialSystemMessage, "createInitialSystemMessage");
function normalizeContext(context) {
  const initialMessage = createInitialSystemMessage(context.systemPrompt, context.tools);
  const messages2 = initialMessage ? [initialMessage, ...context.messages] : context.messages;
  return { messages: messages2 };
}
__name(normalizeContext, "normalizeContext");
function isSystemMessage(message) {
  return message.role === "system";
}
__name(isSystemMessage, "isSystemMessage");
function getCurrentTools(messages2) {
  const tools = /* @__PURE__ */ new Map();
  for (const message of messages2) {
    if (!isSystemMessage(message))
      continue;
    for (const tool of message.toolsRemoved ?? [])
      tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? [])
      tools.set(tool.name, tool);
  }
  return [...tools.values()];
}
__name(getCurrentTools, "getCurrentTools");
function toToolDeclaration(tool) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: JSON.parse(JSON.stringify(tool.parameters)),
    ...tool.constrainedSampling === void 0 ? {} : { constrainedSampling: tool.constrainedSampling }
  };
}
__name(toToolDeclaration, "toToolDeclaration");
function declarationsEqual(left, right) {
  return JSON.stringify(toToolDeclaration(left)) === JSON.stringify(toToolDeclaration(right));
}
__name(declarationsEqual, "declarationsEqual");
function getToolStateChanges(previous, current) {
  const previousTools = new Map(previous.map((tool) => [tool.name, tool]));
  const currentTools = new Map(current.map((tool) => [tool.name, tool]));
  return {
    toolsAdded: current.filter((tool) => {
      const previousTool = previousTools.get(tool.name);
      return previousTool === void 0 || !declarationsEqual(previousTool, tool);
    }).map(toToolDeclaration),
    toolsRemoved: previous.filter((tool) => {
      const currentTool = currentTools.get(tool.name);
      return currentTool === void 0 || !declarationsEqual(tool, currentTool);
    }).map((tool) => ({ name: tool.name }))
  };
}
__name(getToolStateChanges, "getToolStateChanges");

// node_modules/@earendil-works/pi-schema/dist/checks.js
var ALWAYS = /* @__PURE__ */ __name(() => true, "ALWAYS");
var NEVER = /* @__PURE__ */ __name(() => false, "NEVER");
var IS_STRING = /* @__PURE__ */ __name((v) => typeof v === "string", "IS_STRING");
var IS_NUMBER = /* @__PURE__ */ __name((v) => Number.isFinite(v), "IS_NUMBER");
var IS_INTEGER = /* @__PURE__ */ __name((v) => Number.isInteger(v), "IS_INTEGER");
var IS_BOOLEAN = /* @__PURE__ */ __name((v) => typeof v === "boolean", "IS_BOOLEAN");
var IS_NULL = /* @__PURE__ */ __name((v) => v === null, "IS_NULL");
var IS_ARRAY = /* @__PURE__ */ __name((v) => Array.isArray(v), "IS_ARRAY");
var IS_BYTES = /* @__PURE__ */ __name((v) => v instanceof Uint8Array, "IS_BYTES");
var IS_BIGINT = /* @__PURE__ */ __name((v) => typeof v === "bigint", "IS_BIGINT");
var IS_UNDEFINED = /* @__PURE__ */ __name((v) => v === void 0, "IS_UNDEFINED");
var IS_OBJECT = /* @__PURE__ */ __name((v) => isObject(v), "IS_OBJECT");
function isObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);
}
__name(isObject, "isObject");
var TYPE_CHECKS = /* @__PURE__ */ new Map([
  ["string", IS_STRING],
  ["number", IS_NUMBER],
  ["integer", IS_INTEGER],
  ["boolean", IS_BOOLEAN],
  ["null", IS_NULL],
  ["array", IS_ARRAY],
  ["object", IS_OBJECT],
  ["bytes", IS_BYTES],
  ["bigint", IS_BIGINT],
  ["undefined", IS_UNDEFINED]
]);
var leaves = new WeakMap([
  [IS_STRING, [1, void 0]],
  [IS_NUMBER, [2, void 0]],
  [IS_INTEGER, [3, void 0]],
  [IS_BOOLEAN, [4, void 0]],
  [IS_NULL, [5, void 0]],
  [ALWAYS, [6, void 0]]
]);
function leafOf(check) {
  return leaves.get(check);
}
__name(leafOf, "leafOf");
function leaf(code, arg, check) {
  leaves.set(check, [code, arg]);
  return check;
}
__name(leaf, "leaf");
var Bounds = class {
  static {
    __name(this, "Bounds");
  }
  min;
  max;
  xmin;
  xmax;
  constructor(min, max, xmin, xmax) {
    this.min = min;
    this.max = max;
    this.xmin = xmin;
    this.xmax = xmax;
  }
};
function leafOk(code, x, arg) {
  switch (code) {
    case 1:
      return typeof x === "string";
    case 2:
      return Number.isFinite(x);
    case 3:
      return Number.isInteger(x);
    case 4:
      return typeof x === "boolean";
    case 5:
      return x === null;
    case 7:
      return x === arg;
    case 8: {
      const list = arg;
      for (let i = 0; i < list.length; i++)
        if (list[i] === x)
          return true;
      return false;
    }
    case 9:
      return (typeBits(x) & arg) !== 0;
    case 10:
      return Number.isInteger(x) && inBounds(x, arg);
    case 11:
      return Number.isFinite(x) && inBounds(x, arg);
    case 12:
      return typeof x === "string" && lengthOk(x, arg.min, arg.max);
    case 13:
      return typeof x === "string" && arg.test(x);
    default:
      return true;
  }
}
__name(leafOk, "leafOk");
function inBounds(x, b) {
  return x >= b.min && x <= b.max && x > b.xmin && x < b.xmax;
}
__name(inBounds, "inBounds");
var GUARD_NONE = 0;
var GUARD_STRICT = 1;
var GUARD_LOOSE = 2;
var CODE = 15;
var REQUIRED = 16;
var INHERITED = 32;
function and(parts) {
  switch (parts.length) {
    case 0:
      return ALWAYS;
    case 1:
      return parts[0];
    case 2: {
      const [a, b] = parts;
      return (v) => a(v) && b(v);
    }
    case 3: {
      const [a, b, c] = parts;
      return (v) => a(v) && b(v) && c(v);
    }
    default:
      return (v) => {
        for (let i = 0; i < parts.length; i++)
          if (!parts[i](v))
            return false;
        return true;
      };
  }
}
__name(and, "and");
function indirect(slot) {
  return (v) => slot.check(v);
}
__name(indirect, "indirect");
function scopedCheck(scope, uri, check) {
  return (v) => {
    scope.push(uri);
    const ok = check(v);
    scope.pop();
    return ok;
  };
}
__name(scopedCheck, "scopedCheck");
function typeCheck(types) {
  if (types.length === 1)
    return (typeof types[0] === "string" ? TYPE_CHECKS.get(types[0]) : void 0) ?? NEVER;
  return maskCheck(typeMask(types));
}
__name(typeCheck, "typeCheck");
var TYPE_BITS = /* @__PURE__ */ new Map([
  ["string", 1],
  ["number", 2],
  ["integer", 4],
  ["boolean", 8],
  ["null", 16],
  ["array", 32],
  ["object", 64],
  ["bytes", 128],
  ["bigint", 256],
  ["undefined", 512]
]);
function typeMask(types) {
  let mask = 0;
  for (const t of types)
    if (typeof t === "string")
      mask |= TYPE_BITS.get(t) ?? 0;
  return mask;
}
__name(typeMask, "typeMask");
function typeBits(v) {
  switch (typeof v) {
    case "string":
      return 1;
    case "number":
      return Number.isInteger(v) ? 6 : Number.isFinite(v) ? 2 : 0;
    case "boolean":
      return 8;
    case "object":
      return v === null ? 16 : Array.isArray(v) ? 32 : v instanceof Uint8Array ? 128 : 64;
    case "bigint":
      return 256;
    case "undefined":
      return 512;
    default:
      return 0;
  }
}
__name(typeBits, "typeBits");
function maskCheck(mask) {
  return leaf(9, mask, (v) => (typeBits(v) & mask) !== 0);
}
__name(maskCheck, "maskCheck");
function maskedAnyCheck(mask, checks) {
  if (checks.length === 0)
    return maskCheck(mask);
  const rest = checks.length === 1 ? checks[0] : anyCheck(checks);
  return (v) => (typeBits(v) & mask) !== 0 || rest(v);
}
__name(maskedAnyCheck, "maskedAnyCheck");
function bytesCheck(min, max) {
  return (v) => v instanceof Uint8Array && v.length >= min && v.length <= max;
}
__name(bytesCheck, "bytesCheck");
function codePoints(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) {
    const c = s.charCodeAt(i);
    if (c >= 55296 && c <= 56319 && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343)
        i++;
    }
  }
  return n;
}
__name(codePoints, "codePoints");
function lengthOk(s, min, max) {
  const units = s.length;
  if (units < min)
    return false;
  if (units < 2 * min && codePoints(s) < min)
    return false;
  return units <= max || codePoints(s) <= max;
}
__name(lengthOk, "lengthOk");
function stringCheck(strict, min, max, re, format) {
  if (re !== void 0 && min === 0 && max === Number.POSITIVE_INFINITY && format === void 0) {
    return strict ? leaf(13, re, (v) => typeof v === "string" && re.test(v)) : (v) => typeof v !== "string" || re.test(v);
  }
  if (re === void 0 && format === void 0) {
    return strict ? leaf(12, new Bounds(min, max, 0, 0), (v) => typeof v === "string" && lengthOk(v, min, max)) : (v) => typeof v !== "string" || lengthOk(v, min, max);
  }
  return (v) => {
    if (typeof v !== "string")
      return !strict;
    return lengthOk(v, min, max) && (re === void 0 || re.test(v)) && (format === void 0 || format(v));
  };
}
__name(stringCheck, "stringCheck");
function numberCheck(mode, min, max, xmin, xmax, multipleOf) {
  const check = /* @__PURE__ */ __name((v) => {
    if (typeof v !== "number" && typeof v !== "bigint")
      return mode === 0;
    if (mode === 3 ? typeof v !== "bigint" : mode !== 0 && !Number.isFinite(v))
      return false;
    if (mode === 2 && !Number.isInteger(v))
      return false;
    return v >= min && v <= max && v > xmin && v < xmax && (multipleOf === void 0 || isMultiple(v, multipleOf));
  }, "check");
  const plain = typeof min === "number" && typeof max === "number" && typeof xmin === "number" && typeof xmax === "number";
  if (mode === 0 || mode === 3 || multipleOf !== void 0 || !plain)
    return check;
  return leaf(mode === 2 ? 10 : 11, new Bounds(min, max, xmin, xmax), check);
}
__name(numberCheck, "numberCheck");
function isMultiple(v, d) {
  if (typeof v === "bigint" || typeof d === "bigint") {
    if (typeof v === "number" && !Number.isInteger(v) || typeof d === "number" && !Number.isInteger(d))
      return false;
    const divisor = BigInt(d);
    return divisor !== 0n && BigInt(v) % divisor === 0n;
  }
  const q = v / d;
  if (Number.isInteger(q))
    return true;
  if (!Number.isFinite(q))
    return v % d === 0;
  const [vc, ve] = decimal(v);
  const [dc, de] = decimal(d);
  return ve >= de ? vc * 10n ** BigInt(ve - de) % dc === 0n : vc % (dc * 10n ** BigInt(de - ve)) === 0n;
}
__name(isMultiple, "isMultiple");
function decimal(x) {
  const [mantissa, exponent = "0"] = Math.abs(x).toString().split("e");
  const point = mantissa.indexOf(".");
  const fraction = point < 0 ? 0 : mantissa.length - point - 1;
  return [BigInt(mantissa.replace(".", "")), Number(exponent) - fraction];
}
__name(decimal, "decimal");
function guardObject(inner, strict) {
  return strict ? (v) => isObject(v) && inner(v) : (v) => !isObject(v) || inner(v);
}
__name(guardObject, "guardObject");
function guardArray(inner, strict) {
  return strict ? (v) => Array.isArray(v) && inner(v) : (v) => !Array.isArray(v) || inner(v);
}
__name(guardArray, "guardArray");
function declaredObject(entries2, requiredCount, closed, guard) {
  const n = entries2.length;
  return (v) => {
    if (guard !== GUARD_NONE && !isObject(v))
      return guard === GUARD_LOOSE;
    const o = v;
    let required = 0;
    let next = 0;
    for (const k in o) {
      let i = next;
      if (entries2[i] !== k) {
        i = 0;
        while (i < n && entries2[i] !== k)
          i += 3;
        if (i === n) {
          if (closed)
            return false;
          continue;
        }
      }
      next = i + 3;
      const x = o[k];
      const f = entries2[i + 2];
      if (x === void 0 && !(f & REQUIRED))
        continue;
      const c = f & CODE;
      if (c !== 0 ? !leafOk(c, x, entries2[i + 1]) : !entries2[i + 1](x))
        return false;
      if (f & REQUIRED)
        required++;
    }
    return required === requiredCount;
  };
}
__name(declaredObject, "declaredObject");
function openObject(entries2, keys, extraRequired, patterns, additional, guard) {
  const known = patterns.length > 0 || additional !== void 0 ? new Set(keys) : void 0;
  return (v) => {
    if (guard !== GUARD_NONE && !isObject(v))
      return guard === GUARD_LOOSE;
    const o = v;
    for (let i = 0; i < entries2.length; i += 3) {
      const k = entries2[i];
      const x = o[k];
      const f = entries2[i + 2];
      if (x === void 0 && !(f & REQUIRED && Object.hasOwn(o, k)) || f & INHERITED && !Object.hasOwn(o, k)) {
        if (f & REQUIRED)
          return false;
        continue;
      }
      const c = f & CODE;
      if (c !== 0 ? !leafOk(c, x, entries2[i + 1]) : !entries2[i + 1](x))
        return false;
    }
    for (let i = 0; i < extraRequired.length; i++)
      if (!Object.hasOwn(o, extraRequired[i]))
        return false;
    if (known === void 0)
      return true;
    for (const k of Object.keys(o)) {
      let matched = known.has(k);
      for (let i = 0; i < patterns.length; i++) {
        if (patterns[i][0].test(k)) {
          matched = true;
          if (!patterns[i][1](o[k]))
            return false;
        }
      }
      if (!matched && additional !== void 0 && !additional(o[k]))
        return false;
    }
    return true;
  };
}
__name(openObject, "openObject");
function propertyNamesCheck(check) {
  return (v) => {
    for (const k in v)
      if (!check(k))
        return false;
    return true;
  };
}
__name(propertyNamesCheck, "propertyNamesCheck");
function propertyCountCheck(min, max) {
  return (v) => {
    let n = 0;
    for (const _ in v)
      n++;
    return n >= min && n <= max;
  };
}
__name(propertyCountCheck, "propertyCountCheck");
function dependentRequiredCheck(entries2) {
  return (v) => {
    const o = v;
    for (const [k, list] of entries2)
      if (Object.hasOwn(o, k)) {
        for (const r of list)
          if (!Object.hasOwn(o, r))
            return false;
      }
    return true;
  };
}
__name(dependentRequiredCheck, "dependentRequiredCheck");
function dependentSchemasCheck(entries2) {
  return (v) => {
    for (const [k, check] of entries2)
      if (Object.hasOwn(v, k) && !check(v))
        return false;
    return true;
  };
}
__name(dependentSchemasCheck, "dependentSchemasCheck");
var NO_LEAF = [0, void 0];
function listCheck(guard, min, max, prefix, rest) {
  const n = prefix.length;
  const [code, arg] = (rest === void 0 ? void 0 : leafOf(rest)) ?? NO_LEAF;
  return (v) => {
    if (!Array.isArray(v))
      return guard === GUARD_LOOSE;
    const length = v.length;
    if (length < min || length > max)
      return false;
    const m = length < n ? length : n;
    for (let i = 0; i < m; i++)
      if (!prefix[i](v[i]))
        return false;
    if (rest === void 0)
      return true;
    if (code !== 0) {
      for (let i = n; i < length; i++)
        if (!leafOk(code, v[i], arg))
          return false;
      return true;
    }
    for (let i = n; i < length; i++)
      if (!rest(v[i]))
        return false;
    return true;
  };
}
__name(listCheck, "listCheck");
function itemsCheck(prefix, rest) {
  return listCheck(GUARD_NONE, 0, Number.POSITIVE_INFINITY, prefix, rest);
}
__name(itemsCheck, "itemsCheck");
function lengthCheck(min, max) {
  return (v) => v.length >= min && v.length <= max;
}
__name(lengthCheck, "lengthCheck");
function containsCheck(check, min, max) {
  return (v) => {
    const list = v;
    let n = 0;
    for (let i = 0; i < list.length; i++)
      if (check(list[i]) && ++n > max)
        return false;
    return n >= min;
  };
}
__name(containsCheck, "containsCheck");
function uniqueCheck(v) {
  const list = v;
  for (let i = 1; i < list.length; i++)
    for (let j = 0; j < i; j++)
      if (deepEqual(list[i], list[j]))
        return false;
  return true;
}
__name(uniqueCheck, "uniqueCheck");
function enumCheck(values) {
  const primitives = values.filter((x) => typeof x !== "object" || x === null);
  if (primitives.length === values.length && primitives.length <= 8) {
    return leaf(8, primitives, (v) => {
      for (let i = 0; i < primitives.length; i++)
        if (primitives[i] === v)
          return true;
      return false;
    });
  }
  const set = new Set(primitives);
  const objects = values.filter((x) => typeof x === "object" && x !== null);
  return (v) => set.has(v) || typeof v === "object" && objects.some((o) => deepEqual(v, o));
}
__name(enumCheck, "enumCheck");
function constCheck(value) {
  if (typeof value !== "object" || value === null)
    return leaf(7, value, (v) => v === value);
  return (v) => deepEqual(v, value);
}
__name(constCheck, "constCheck");
function anyCheck(checks) {
  return (v) => {
    for (let i = 0; i < checks.length; i++)
      if (checks[i](v))
        return true;
    return false;
  };
}
__name(anyCheck, "anyCheck");
function oneCheck(checks) {
  return (v) => {
    let n = 0;
    for (let i = 0; i < checks.length; i++)
      if (checks[i](v) && ++n > 1)
        return false;
    return n === 1;
  };
}
__name(oneCheck, "oneCheck");
function notCheck(check) {
  return (v) => !check(v);
}
__name(notCheck, "notCheck");
function ifCheck(cond, then, otherwise) {
  return (v) => cond(v) ? then(v) : otherwise(v);
}
__name(ifCheck, "ifCheck");
function taggedCheck(key, tags, checks) {
  return (v) => {
    if (!isObject(v))
      return false;
    const tag = v[key];
    for (let i = 0; i < tags.length; i++)
      if (tags[i] === tag)
        return checks[i](v);
    return false;
  };
}
__name(taggedCheck, "taggedCheck");
function deepEqual(a, b) {
  if (a === b)
    return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null)
    return false;
  const array = Array.isArray(a);
  if (array !== Array.isArray(b))
    return false;
  if (array) {
    const x2 = a;
    const y2 = b;
    if (x2.length !== y2.length)
      return false;
    for (let i = 0; i < x2.length; i++)
      if (!deepEqual(x2[i], y2[i]))
        return false;
    return true;
  }
  const x = a;
  const y = b;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length)
    return false;
  for (const k of keys)
    if (!Object.hasOwn(y, k) || !deepEqual(x[k], y[k]))
      return false;
  return true;
}
__name(deepEqual, "deepEqual");

// node_modules/@earendil-works/pi-schema/dist/resolver.js
var DEFAULT_BASE = "https://json-schema.invalid/root.json";
var Resolver = class {
  static {
    __name(this, "Resolver");
  }
  draft;
  /** The base URI the root schema is walked from; walkers apply the root's own `$id` through `baseFor`. */
  rootBase = DEFAULT_BASE;
  /** Schema object to the base URI it was indexed under. */
  baseOf = /* @__PURE__ */ new Map();
  /** URI (with a `#name` fragment) of every `$dynamicAnchor`, to its schema. */
  dynamicAnchors = /* @__PURE__ */ new Map();
  root;
  options;
  registry = /* @__PURE__ */ new Map();
  rejectUnresolved;
  /** The references that named nothing and resolved to `false` (with `unresolvedRefs: "reject"`). */
  unresolved = /* @__PURE__ */ new Set();
  resources = /* @__PURE__ */ new Map();
  anchors = /* @__PURE__ */ new Map();
  indexed = false;
  constructor(root, options) {
    this.draft = options.draft === "7" ? "7" : "2020-12";
    this.root = root;
    this.options = options;
    this.rejectUnresolved = options.unresolvedRefs === "reject";
  }
  /**
   * The base URI of `node`, whose parent has `base`: its `$id` changes it, unless draft 7 makes the `$id` inert. Once
   * the schema is indexed, the indexed base (a resolved reference target already has its own).
   */
  baseFor(node, base) {
    let indexed = this.baseOf.get(node);
    if (indexed !== void 0)
      return indexed;
    const id = node.$id;
    if (typeof id !== "string")
      return base;
    if (!this.indexed) {
      this.ensureIndexed();
      indexed = this.baseOf.get(node);
      if (indexed !== void 0)
        return indexed;
    }
    if (this.draft === "7" && (typeof node.$ref === "string" || id.startsWith("#")))
      return base;
    return documentOf(resolveUri(id, base));
  }
  /** Indexes the root schema and the registered documents' URIs (once). */
  ensureIndexed() {
    if (this.indexed)
      return;
    this.indexed = true;
    for (const [uri, schema] of Object.entries(this.options.schemas ?? {})) {
      this.registry.set(documentOf(resolveUri(uri, DEFAULT_BASE)), schema);
    }
    this.resources.set(DEFAULT_BASE, this.root);
    this.index(this.root, DEFAULT_BASE);
  }
  /**
   * The schema a reference names, with the base URI it compiles under. Throws if it names nothing, or, with
   * `unresolvedRefs: "reject"`, resolves to `false`, the schema no value passes.
   */
  resolve(ref, base) {
    this.ensureIndexed();
    if (!this.rejectUnresolved)
      return this.find(ref, base);
    try {
      return this.find(ref, base);
    } catch {
      this.unresolved.add(resolveUri(ref, base));
      return { node: false, base };
    }
  }
  /** Whether `ref`, from `base`, named nothing and resolved to `false`. */
  isUnresolved(ref, base) {
    return this.unresolved.has(resolveUri(ref, base));
  }
  find(ref, base) {
    const uri = resolveUri(ref, base);
    const doc = documentOf(uri);
    const fragment = uri.length > doc.length ? decodeURIComponent(uri.slice(doc.length + 1)) : "";
    const root = this.resources.has(doc) ? this.resources.get(doc) : this.load(doc);
    if (root === void 0)
      throw new Error(`Unresolved $ref ${ref} (no schema registered for ${doc})`);
    if (fragment === "")
      return { node: root, base: doc };
    if (fragment.startsWith("/"))
      return this.pointer(root, doc, fragment);
    const target = this.anchors.get(`${doc}#${fragment}`);
    if (target === void 0)
      throw new Error(`Unresolved $ref ${ref} (no anchor ${fragment} in ${doc})`);
    return { node: target, base: this.baseOf.get(target) ?? doc };
  }
  /** Whether `node` is the root of the schema resource at `base`. */
  isResource(node, base) {
    this.ensureIndexed();
    return this.resources.get(base) === node;
  }
  // Walks only keywords that hold subschemas: an `$id` inside `enum`, `const` or an unknown keyword names nothing.
  index(node, base) {
    if (!isSchemaObject(node) || this.baseOf.has(node))
      return;
    let b = base;
    const refOnly = this.draft === "7" && typeof node.$ref === "string";
    if (!refOnly && typeof node.$id === "string") {
      if (this.draft === "7" && node.$id.startsWith("#"))
        this.anchors.set(documentOf(b) + node.$id, node);
      else {
        const uri = resolveUri(node.$id, b);
        b = documentOf(uri);
        this.resources.set(b, node);
        if (uri.length > b.length + 1)
          this.anchors.set(uri, node);
      }
    }
    this.baseOf.set(node, b);
    if (refOnly)
      return;
    if (this.draft !== "7") {
      if (typeof node.$anchor === "string")
        this.anchors.set(`${b}#${node.$anchor}`, node);
      if (typeof node.$dynamicAnchor === "string") {
        this.anchors.set(`${b}#${node.$dynamicAnchor}`, node);
        this.dynamicAnchors.set(`${b}#${node.$dynamicAnchor}`, node);
      }
    }
    for (const key of SCHEMA_KEYWORDS)
      this.index(node[key], b);
    for (const key of MAP_KEYWORDS) {
      const map = node[key];
      if (isSchemaObject(map))
        for (const k of Object.keys(map))
          this.index(map[k], b);
    }
    for (const key of ARRAY_KEYWORDS) {
      const list = node[key];
      if (Array.isArray(list))
        for (const s of list)
          this.index(s, b);
    }
  }
  load(doc) {
    const schema = this.registry.get(doc);
    if (schema === void 0)
      return void 0;
    this.resources.set(doc, schema);
    this.index(schema, doc);
    return schema;
  }
  pointer(root, base, fragment) {
    let node = root;
    let b = base;
    for (const raw of fragment.split("/").slice(1)) {
      const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      node = typeof node === "object" && node !== null && Object.hasOwn(node, key) ? node[key] : void 0;
      if (node === void 0)
        throw new Error(`Unresolved $ref #${fragment} in ${base}`);
      if (typeof node === "object" && node !== null)
        b = this.baseOf.get(node) ?? b;
    }
    return { node, base: b };
  }
};
var SCHEMA_KEYWORDS = [
  "additionalProperties",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "contentSchema",
  "items"
];
var MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];
var ARRAY_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"];
function isSchemaObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isSchemaObject, "isSchemaObject");
function resolveUri(ref, base) {
  try {
    return new URL(ref, base).href;
  } catch {
    return ref.startsWith("#") ? documentOf(base) + ref : ref;
  }
}
__name(resolveUri, "resolveUri");
function documentOf(uri) {
  const hash = uri.indexOf("#");
  return hash < 0 ? uri : uri.slice(0, hash);
}
__name(documentOf, "documentOf");

// node_modules/@earendil-works/pi-schema/dist/shared.js
function sharedRegex(source) {
  const hit = regexes.get(source)?.deref();
  if (hit !== void 0)
    return hit;
  let re;
  try {
    re = new RegExp(source, "u");
  } catch {
    re = new RegExp(source);
  }
  regexes.set(source, new WeakRef(re));
  regexCleanup.register(re, source);
  return re;
}
__name(sharedRegex, "sharedRegex");
var regexes = /* @__PURE__ */ new Map();
var regexCleanup = new FinalizationRegistry((source) => {
  if (regexes.get(source)?.deref() === void 0)
    regexes.delete(source);
});

// node_modules/@earendil-works/pi-schema/dist/coerce.js
var Coercer = class {
  static {
    __name(this, "Coercer");
  }
  c;
  schema;
  /**
   * The (schema node, value) pairs pass 2 is converting through a re-entry point, as a stack. Conversion can enter
   * a node again with the same value only through a `$ref` or by wrapping a single value into an array (also for
   * schemas that cycle through shared JS objects): a recursive schema that meets a value no branch accepts would
   * convert it without end. A pair already on the stack (primitives by value, objects by reference) leaves the value
   * unchanged. Only those two points push, so schemas without references or wraps pay nothing.
   */
  entered = [];
  /** How often a re-entry was cut short in this coerce() call; results computed across one are not memoized. */
  cuts = 0;
  /**
   * Results of `$ref` targets by (node, value) within one coerce() call: a recursive union whose branches all
   * convert the same children (and all fail) would convert them once per branch, exponentially in the depth.
   */
  memo = void 0;
  constructor(compiler2, schema) {
    this.c = compiler2;
    this.schema = schema;
  }
  /** `value` coerced: a copy along the changed paths only, or `value` itself when nothing changes. */
  coerce(value) {
    const base = this.c.r.rootBase;
    const withoutNulls = this.dropOptionalNulls(value, this.schema, base);
    return this.coerceTypes(this.convertOnly(withoutNulls), this.schema, base);
  }
  /** Pass 2 alone, as TypeBox's `Value.Convert` (the TypeBox conformance tests run it). */
  convertOnly(value) {
    try {
      return this.convert(this.schema, this.c.r.rootBase, value);
    } finally {
      this.memo = void 0;
      this.cuts = 0;
    }
  }
  /** `node` converted for `value` at a re-entry point: unchanged when that pair is already being converted. */
  reenter(node, base, value, memoize) {
    const entered = this.entered;
    for (let i = 0; i < entered.length; i += 2) {
      if (entered[i] === node && Object.is(entered[i + 1], value)) {
        this.cuts++;
        return value;
      }
    }
    const memo = memoize ? this.memo?.get(node) : void 0;
    if (memo?.has(value))
      return memo.get(value);
    const cuts = this.cuts;
    entered.push(node, value);
    let result;
    try {
      result = this.convert(node, base, value);
    } finally {
      entered.length -= 2;
    }
    if (memoize && this.cuts === cuts) {
      this.memo ??= /* @__PURE__ */ new Map();
      let values = this.memo.get(node);
      if (values === void 0) {
        values = /* @__PURE__ */ new Map();
        this.memo.set(node, values);
      }
      values.set(value, result);
    }
    return result;
  }
  /** Whether `value` passes the schema `node`; undefined when `node` cannot be compiled. */
  passes(node, base, value) {
    try {
      return this.c.check(node, this.baseOf(node, base))(value);
    } catch {
      return void 0;
    }
  }
  baseOf(node, base) {
    return isSchemaObject(node) ? this.c.r.baseFor(node, base) : base;
  }
  // ---------------------------------------------------------------------------------------------------------------
  // Pass 1: optional nulls
  // ---------------------------------------------------------------------------------------------------------------
  dropOptionalNulls(value, schema, base) {
    if (!isSchemaObject(schema))
      return value;
    const b = this.baseOf(schema, base);
    if (Array.isArray(value)) {
      return mapItems(value, (item, i) => {
        const itemSchema = itemSchemaAt(schema, i);
        return itemSchema === void 0 ? item : this.dropOptionalNulls(item, itemSchema, b);
      });
    }
    if (!isPlainObject(value))
      return value;
    const properties = isSchemaObject(schema.properties) ? schema.properties : {};
    const patterns = isSchemaObject(schema.patternProperties) ? Object.entries(schema.patternProperties).map(([pattern, item]) => [sharedRegex(pattern), item]) : [];
    const additional = isSchemaObject(schema.additionalProperties) ? schema.additionalProperties : void 0;
    if (patterns.length === 0 && additional === void 0 && !isSchemaObject(schema.properties))
      return value;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    let out;
    const set = /* @__PURE__ */ __name((key, next) => {
      if (next === (out ?? value)[key])
        return;
      out ??= { ...value };
      out[key] = next;
    }, "set");
    for (const [key, property] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key))
        continue;
      const isRef = isSchemaObject(property) && typeof property.$ref === "string";
      if (value[key] === null && !required.has(key) && !isRef && this.passes(property, b, null) === false) {
        out ??= { ...value };
        delete out[key];
        continue;
      }
      set(key, this.dropOptionalNulls(value[key], property, b));
    }
    if (patterns.length > 0 || additional !== void 0) {
      for (const key of Object.keys(value)) {
        let matched = Object.hasOwn(properties, key);
        for (const [pattern, item] of patterns) {
          if (!pattern.test(key))
            continue;
          matched = true;
          set(key, this.dropOptionalNulls((out ?? value)[key], item, b));
        }
        if (!matched && additional !== void 0)
          set(key, this.dropOptionalNulls(value[key], additional, b));
      }
    }
    return out ?? value;
  }
  // ---------------------------------------------------------------------------------------------------------------
  // Pass 2: TypeBox's conversion rules
  // ---------------------------------------------------------------------------------------------------------------
  convert(node, base, value) {
    if (!isSchemaObject(node))
      return value;
    const b = this.baseOf(node, base);
    if (typeof node.$ref === "string") {
      let target;
      try {
        target = this.c.r.resolve(node.$ref, b);
      } catch {
        return value;
      }
      return isSchemaObject(target.node) ? this.reenter(target.node, target.base, value, true) : value;
    }
    return this.convertNode(node, b, value);
  }
  /** One schema node's conversion: its first keyword among `const`, `enum`, the unions, `allOf` and `type`. */
  convertNode(node, b, value) {
    if (Object.hasOwn(node, "const"))
      return convertLiteral(node.const, value);
    if (Array.isArray(node.enum))
      return this.convertEnum(node, node.enum, b, value);
    if (Array.isArray(node.anyOf))
      return this.convertUnion(node, node.anyOf, b, value);
    if (Array.isArray(node.oneOf))
      return this.convertUnion(node, node.oneOf, b, value);
    if (Array.isArray(node.allOf)) {
      let next = value;
      for (const member of node.allOf)
        next = this.convert(member, b, next);
      return this.convertMembers(node, b, next);
    }
    switch (node.type) {
      case "string":
        return orValue(tryString(value), value);
      case "number":
        return orValue(tryNumber(value), value);
      case "integer": {
        const result = tryNumber(value);
        return result === void 0 ? value : Math.trunc(result.value);
      }
      case "boolean":
        return orValue(tryBoolean(value), value);
      case "null":
        return orValue(tryNull(value), value);
      case "bigint":
        return orValue(tryBigInt(value), value);
      case "undefined":
        return orValue(tryUndefined(value), value);
      case "array":
        return this.convertArray(node, b, value);
      case "object":
        return this.convertObject(node, b, value);
      case void 0:
        if (node.properties !== void 0 || node.patternProperties !== void 0) {
          return this.convertObject(node, b, value);
        }
        if (node.items !== void 0 || node.prefixItems !== void 0)
          return this.convertArray(node, b, value);
        return value;
      default:
        return value;
    }
  }
  /** An enum is a union of its values: a member stays, else the first value the input converts to. */
  convertEnum(node, values, base, value) {
    if (values.some((member) => member === value))
      return value;
    for (const member of values) {
      const candidate = convertLiteral(member, value);
      if (candidate !== value && this.passes(node, base, candidate) === true)
        return candidate;
    }
    return value;
  }
  /**
   * A value one branch accepts stays; else the first branch's conversion that the whole union accepts. Branches are
   * converted in order and only until one is accepted, so a later recursive branch is not entered needlessly. A node
   * that also declares members (plain JSON Schema; TypeBox's never do) converts them into each candidate before it is
   * checked, so a branch is not discarded for a sibling property that is converted after it.
   */
  convertUnion(node, branches, base, value) {
    if (branches.some((branch) => this.passes(branch, base, value) === true))
      return this.convertMembers(node, base, value);
    for (const branch of branches) {
      const candidate = this.convertMembers(node, base, this.convert(branch, base, value));
      if (this.passes(node, base, candidate) === true)
        return candidate;
    }
    return this.convertMembers(node, base, value);
  }
  /** The object members of a union or intersection node, when it declares any. */
  convertMembers(node, base, value) {
    const declares = node.properties !== void 0 || node.patternProperties !== void 0 || node.additionalProperties !== void 0;
    return declares ? this.convertObject(node, base, value) : value;
  }
  convertArray(node, base, value) {
    const prefix = Array.isArray(node.items) ? node.items : Array.isArray(node.prefixItems) ? node.prefixItems : void 0;
    if (prefix !== void 0) {
      if (!Array.isArray(value))
        return value;
      const rest = Array.isArray(node.items) ? void 0 : node.items;
      return mapItems(value, (item2, i) => {
        const schema = i < prefix.length ? prefix[i] : rest;
        return schema === void 0 ? item2 : this.convert(schema, base, item2);
      });
    }
    if (Array.isArray(value)) {
      return node.items === void 0 ? value : mapItems(value, (item2) => this.convert(node.items, base, item2));
    }
    const item = node.items;
    return [isSchemaObject(item) ? this.reenter(item, base, value, false) : value];
  }
  convertObject(node, base, value) {
    if (!isPlainObject(value))
      return value;
    const properties = isSchemaObject(node.properties) ? node.properties : {};
    const patterns = isSchemaObject(node.patternProperties) ? Object.entries(node.patternProperties).map(([pattern, schema]) => [sharedRegex(pattern), schema]) : [];
    const additional = isSchemaObject(node.additionalProperties) ? node.additionalProperties : void 0;
    let out;
    for (const key of Object.keys(value)) {
      if (value[key] === void 0)
        continue;
      let next = value[key];
      let matched = Object.hasOwn(properties, key);
      if (matched)
        next = this.convert(properties[key], base, next);
      for (const [pattern, schema] of patterns) {
        if (!pattern.test(key))
          continue;
        matched = true;
        next = this.convert(schema, base, next);
      }
      if (!matched && additional !== void 0)
        next = this.convert(additional, base, next);
      if (next !== value[key]) {
        out ??= { ...value };
        out[key] = next;
      }
    }
    return out ?? value;
  }
  // ---------------------------------------------------------------------------------------------------------------
  // Pass 3: primitive coercion by type
  // ---------------------------------------------------------------------------------------------------------------
  coerceTypes(value, schema, base) {
    if (!isSchemaObject(schema))
      return value;
    const b = this.baseOf(schema, base);
    let next = value;
    if (Array.isArray(schema.allOf))
      for (const member of schema.allOf)
        next = this.coerceTypes(next, member, b);
    if (Array.isArray(schema.anyOf))
      next = this.coerceUnion(next, schema.anyOf, b);
    if (Array.isArray(schema.oneOf))
      next = this.coerceUnion(next, schema.oneOf, b);
    const types = typesOf(schema);
    const matchesUnionMember = types.length > 1 && types.some((type) => matchesType(next, type));
    if (types.length > 0 && !matchesUnionMember) {
      for (const type of types) {
        const candidate = coercePrimitive(next, type);
        if (candidate !== next) {
          next = candidate;
          break;
        }
      }
    }
    if (types.includes("object") && isPlainObject(next))
      next = this.coerceProperties(next, schema, b);
    if (types.includes("array") && Array.isArray(next))
      next = this.coerceItems(next, schema, b);
    return next;
  }
  coerceUnion(value, branches, base) {
    for (const branch of branches)
      if (this.passes(branch, base, value) === true)
        return value;
    for (const branch of branches) {
      const coerced = this.coerceTypes(value, branch, base);
      if (this.passes(branch, base, coerced) === true)
        return coerced;
    }
    return value;
  }
  coerceProperties(value, schema, base) {
    const properties = isSchemaObject(schema.properties) ? schema.properties : {};
    const patterns = isSchemaObject(schema.patternProperties) ? Object.entries(schema.patternProperties).map(([pattern, item]) => [sharedRegex(pattern), item]) : [];
    const additional = isSchemaObject(schema.additionalProperties) ? schema.additionalProperties : void 0;
    let out;
    const set = /* @__PURE__ */ __name((key, next) => {
      if (next === (out ?? value)[key])
        return;
      out ??= { ...value };
      out[key] = next;
    }, "set");
    for (const [key, property] of Object.entries(properties)) {
      if (key in value)
        set(key, this.coerceTypes(value[key], property, base));
    }
    for (const key of Object.keys(value)) {
      let matched = Object.hasOwn(properties, key);
      for (const [pattern, item] of patterns) {
        if (!pattern.test(key))
          continue;
        matched = true;
        set(key, this.coerceTypes((out ?? value)[key], item, base));
      }
      if (!matched && additional !== void 0)
        set(key, this.coerceTypes(value[key], additional, base));
    }
    return out ?? value;
  }
  coerceItems(value, schema, base) {
    return mapItems(value, (item, i) => {
      const itemSchema = itemSchemaAt(schema, i);
      return isSchemaObject(itemSchema) ? this.coerceTypes(item, itemSchema, base) : item;
    });
  }
};
function itemSchemaAt(schema, index) {
  if (Array.isArray(schema.items))
    return schema.items[index];
  if (Array.isArray(schema.prefixItems) && index < schema.prefixItems.length)
    return schema.prefixItems[index];
  return schema.items;
}
__name(itemSchemaAt, "itemSchemaAt");
function mapItems(items, map) {
  let out;
  for (let i = 0; i < items.length; i++) {
    const next = map(items[i], i);
    if (next === items[i])
      continue;
    out ??= items.slice();
    out[i] = next;
  }
  return out ?? items;
}
__name(mapItems, "mapItems");
function orValue(result, value) {
  return result === void 0 ? value : result.value;
}
__name(orValue, "orValue");
function convertLiteral(literal, value) {
  if (literal === value)
    return value;
  const result = typeof literal === "string" ? tryString(value) : typeof literal === "number" ? tryNumber(value) : typeof literal === "boolean" ? tryBoolean(value) : typeof literal === "bigint" ? tryBigInt(value) : void 0;
  return result !== void 0 && result.value === literal ? result.value : value;
}
__name(convertLiteral, "convertLiteral");
function tryString(value) {
  if (typeof value === "bigint" || typeof value === "boolean" || isFiniteNumber(value))
    return { value: String(value) };
  if (value === null)
    return { value: "null" };
  if (typeof value === "string")
    return { value };
  if (value === void 0)
    return { value: "" };
  return void 0;
}
__name(tryString, "tryString");
var MAX_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
var MIN_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
function tryNumber(value) {
  if (typeof value === "bigint")
    return value <= MAX_BIGINT && value >= MIN_BIGINT ? { value: Number(value) } : void 0;
  if (typeof value === "boolean")
    return { value: value ? 1 : 0 };
  if (isFiniteNumber(value))
    return { value };
  if (value === null || value === void 0)
    return { value: 0 };
  if (typeof value !== "string")
    return void 0;
  const coerced = +value;
  if (Number.isFinite(coerced))
    return { value: coerced };
  const lowercase = value.toLowerCase();
  if (lowercase === "false")
    return { value: 0 };
  if (lowercase === "true")
    return { value: 1 };
  const big = bigIntOfString(value);
  return big !== void 0 && big <= MAX_BIGINT && big >= MIN_BIGINT ? { value: Number(big) } : void 0;
}
__name(tryNumber, "tryNumber");
function bigIntOfString(value) {
  if (/^-?(0|[1-9]\d*)n$/.test(value))
    return BigInt(value.slice(0, -1));
  if (/^-?(0|[1-9]\d*)\.\d+$/.test(value))
    return BigInt(value.split(".")[0]);
  if (/^-?(0|[1-9]\d*)$/.test(value))
    return BigInt(value);
  return void 0;
}
__name(bigIntOfString, "bigIntOfString");
function tryBigInt(value) {
  if (typeof value === "bigint")
    return { value };
  if (typeof value === "boolean")
    return { value: value ? 1n : 0n };
  if (isFiniteNumber(value))
    return { value: BigInt(Math.trunc(value)) };
  if (value === null || value === void 0)
    return { value: 0n };
  if (typeof value !== "string")
    return void 0;
  const big = bigIntOfString(value);
  if (big !== void 0)
    return { value: big };
  const lowercase = value.toLowerCase();
  return lowercase === "false" ? { value: 0n } : lowercase === "true" ? { value: 1n } : void 0;
}
__name(tryBigInt, "tryBigInt");
function tryUndefined(value) {
  if (value === void 0 || value === null || value === 0n || value === false || value === 0)
    return { value: void 0 };
  if (typeof value !== "string")
    return void 0;
  const lowercase = value.toLowerCase();
  return lowercase === "undefined" || lowercase === "null" || value === "" || value === "0" ? { value: void 0 } : void 0;
}
__name(tryUndefined, "tryUndefined");
function tryBoolean(value) {
  if (typeof value === "bigint")
    return value === 0n ? { value: false } : value === 1n ? { value: true } : void 0;
  if (typeof value === "boolean")
    return { value };
  if (isFiniteNumber(value))
    return value === 0 ? { value: false } : value === 1 ? { value: true } : void 0;
  if (value === null || value === void 0)
    return { value: false };
  if (typeof value !== "string")
    return void 0;
  const lowercase = value.toLowerCase();
  if (lowercase === "false" || value === "0")
    return { value: false };
  if (lowercase === "true" || value === "1")
    return { value: true };
  return void 0;
}
__name(tryBoolean, "tryBoolean");
function tryNull(value) {
  if (typeof value === "bigint")
    return value === 0n ? { value: null } : void 0;
  if (typeof value === "boolean")
    return value === false ? { value: null } : void 0;
  if (isFiniteNumber(value))
    return value === 0 ? { value: null } : void 0;
  if (value === null || value === void 0)
    return { value: null };
  if (typeof value !== "string")
    return void 0;
  const lowercase = value.toLowerCase();
  return lowercase === "undefined" || lowercase === "null" || value === "" || value === "0" ? { value: null } : void 0;
}
__name(tryNull, "tryNull");
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
__name(isFiniteNumber, "isFiniteNumber");
function typesOf(schema) {
  if (typeof schema.type === "string")
    return [schema.type];
  if (Array.isArray(schema.type))
    return schema.type.filter((type) => typeof type === "string");
  return [];
}
__name(typesOf, "typesOf");
function matchesType(value, type) {
  switch (type) {
    case "number":
      return Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "null":
      return value === null;
    case "bigint":
      return typeof value === "bigint";
    case "undefined":
      return value === void 0;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}
__name(matchesType, "matchesType");
function coercePrimitive(value, type) {
  switch (type) {
    case "number":
    case "integer": {
      if (value === null)
        return 0;
      if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        if (type === "number" ? Number.isFinite(parsed) : Number.isInteger(parsed))
          return parsed;
      }
      if (typeof value === "boolean")
        return value ? 1 : 0;
      return value;
    }
    case "boolean":
      if (value === null)
        return false;
      if (value === "true" || value === 1)
        return true;
      if (value === "false" || value === 0)
        return false;
      return value;
    case "string":
      if (value === null)
        return "";
      if (typeof value === "number" || typeof value === "boolean")
        return String(value);
      return value;
    case "null":
      return value === "" || value === 0 || value === false ? null : value;
    default:
      return value;
  }
}
__name(coercePrimitive, "coercePrimitive");
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isPlainObject, "isPlainObject");

// node_modules/@earendil-works/pi-schema/dist/annotations.js
function newAnnotations() {
  return { props: null, allProps: false, items: 0, allItems: false, indexes: null };
}
__name(newAnnotations, "newAnnotations");
function merge(a, b) {
  if (b.props !== null)
    for (const k of b.props)
      addProp(a, k);
  a.allProps ||= b.allProps;
  if (b.items > a.items)
    a.items = b.items;
  a.allItems ||= b.allItems;
  if (b.indexes !== null)
    for (const i of b.indexes)
      addIndex(a, i);
}
__name(merge, "merge");
function addProp(a, key) {
  if (a.props === null)
    a.props = /* @__PURE__ */ new Set();
  a.props.add(key);
}
__name(addProp, "addProp");
function addIndex(a, index) {
  if (a.indexes === null)
    a.indexes = /* @__PURE__ */ new Set();
  a.indexes.add(index);
}
__name(addIndex, "addIndex");
var ANNOTATING_TRUE = /* @__PURE__ */ __name(() => true, "ANNOTATING_TRUE");
var ANNOTATING_FALSE = /* @__PURE__ */ __name(() => false, "ANNOTATING_FALSE");
function indirectAnnotating(slot) {
  return (v, a) => slot.check(v, a);
}
__name(indirectAnnotating, "indirectAnnotating");
function ignoreAnnotations(check) {
  return (v) => check(v);
}
__name(ignoreAnnotations, "ignoreAnnotations");
function withFreshAnnotations(check) {
  return (v) => check(v, newAnnotations());
}
__name(withFreshAnnotations, "withFreshAnnotations");
function scopedAnnotating(scope, uri, check) {
  return (v, a) => {
    scope.push(uri);
    const ok = check(v, a);
    scope.pop();
    return ok;
  };
}
__name(scopedAnnotating, "scopedAnnotating");
function isolateAnnotations(check) {
  return (v, a) => {
    const b = newAnnotations();
    if (!check(v, b))
      return false;
    merge(a, b);
    return true;
  };
}
__name(isolateAnnotations, "isolateAnnotations");
function annotateAll(plain, parts) {
  return (v, a) => {
    if (!plain(v))
      return false;
    for (let i = 0; i < parts.length; i++)
      if (!parts[i](v, a))
        return false;
    return true;
  };
}
__name(annotateAll, "annotateAll");
function annotateObject(props, patterns, additional) {
  const declared = new Set(props.map(([k]) => k));
  return (v, a) => {
    if (!isObject(v))
      return true;
    const seen = [];
    for (const [k, check] of props) {
      if (!Object.hasOwn(v, k))
        continue;
      if (!check(v[k]))
        return false;
      seen.push(k);
    }
    for (const k of Object.keys(v)) {
      let matched = declared.has(k);
      for (const [re, check] of patterns) {
        if (re.test(k)) {
          if (!check(v[k]))
            return false;
          matched = true;
          seen.push(k);
        }
      }
      if (!matched && additional !== void 0) {
        if (!additional(v[k]))
          return false;
        seen.push(k);
      }
    }
    for (const k of seen)
      addProp(a, k);
    return true;
  };
}
__name(annotateObject, "annotateObject");
function annotateArray(prefix, rest, contains, minContains, maxContains) {
  return (v, a) => {
    if (!Array.isArray(v))
      return true;
    const m = Math.min(v.length, prefix.length);
    for (let i = 0; i < m; i++)
      if (!prefix[i](v[i]))
        return false;
    if (rest !== void 0) {
      for (let i = prefix.length; i < v.length; i++)
        if (!rest(v[i]))
          return false;
      a.allItems = true;
    }
    if (m > a.items)
      a.items = m;
    if (contains !== void 0) {
      let n = 0;
      for (let i = 0; i < v.length; i++) {
        if (contains(v[i])) {
          n++;
          addIndex(a, i);
        }
      }
      if (n < minContains || n > maxContains)
        return false;
    }
    return true;
  };
}
__name(annotateArray, "annotateArray");
function annotateAny(branches, exactlyOne) {
  return (v, a) => {
    let n = 0;
    for (const branch of branches) {
      const b = newAnnotations();
      if (branch(v, b)) {
        n++;
        merge(a, b);
      }
    }
    return exactlyOne ? n === 1 : n > 0;
  };
}
__name(annotateAny, "annotateAny");
function annotateIf(cond, then, otherwise) {
  return (v, a) => {
    const b = newAnnotations();
    if (cond(v, b)) {
      merge(a, b);
      return then === void 0 || then(v, a);
    }
    return otherwise === void 0 || otherwise(v, a);
  };
}
__name(annotateIf, "annotateIf");
function annotateDependent(key, check) {
  return (v, a) => !isObject(v) || !Object.hasOwn(v, key) || check(v, a);
}
__name(annotateDependent, "annotateDependent");
function unevaluatedProperties(check) {
  return (v, a) => {
    if (!isObject(v) || a.allProps)
      return true;
    for (const k of Object.keys(v))
      if (!(a.props?.has(k) ?? false) && !check(v[k]))
        return false;
    a.allProps = true;
    return true;
  };
}
__name(unevaluatedProperties, "unevaluatedProperties");
function unevaluatedItems(check) {
  return (v, a) => {
    if (!Array.isArray(v) || a.allItems)
      return true;
    for (let i = a.items; i < v.length; i++)
      if (!(a.indexes?.has(i) ?? false) && !check(v[i]))
        return false;
    a.allItems = true;
    return true;
  };
}
__name(unevaluatedItems, "unevaluatedItems");

// node_modules/@earendil-works/pi-schema/dist/compiler.js
var RESTART = /* @__PURE__ */ Symbol("restart");
var Compiler = class {
  static {
    __name(this, "Compiler");
  }
  r;
  draft;
  formats;
  /** Whether checks track the dynamic scope (the schema has a bookended `$dynamicRef`). */
  dynamic;
  schema;
  scope;
  cache = /* @__PURE__ */ new Map();
  annotatingCache = /* @__PURE__ */ new Map();
  constructor(schema, options, dynamic) {
    this.schema = schema;
    this.r = new Resolver(schema, options);
    this.draft = this.r.draft;
    this.formats = options.formats;
    this.dynamic = dynamic;
    this.scope = [];
  }
  /** The check of the root schema. */
  root() {
    return this.check(this.schema, this.r.rootBase);
  }
  /** The check of a schema (cached by schema object; a recursive reference goes through an indirection). */
  check(node, base) {
    if (node === true)
      return ALWAYS;
    if (node === false)
      return NEVER;
    if (!isSchemaObject(node))
      throw new Error(`A schema must be an object or a boolean, got ${JSON.stringify(node)}`);
    const cached = this.cache.get(node);
    if (cached !== void 0)
      return cached;
    const bare = this.bareType(node);
    if (bare !== void 0)
      return bare;
    const slot = { check: void 0 };
    this.cache.set(node, indirect(slot));
    const check = this.build(node, this.r.baseFor(node, base));
    slot.check = check;
    this.cache.set(node, check);
    return check;
  }
  build(node, base) {
    if (this.draft === "7" && typeof node.$ref === "string")
      return this.ref(node.$ref, base);
    if (this.draft !== "7" && (node.unevaluatedProperties !== void 0 || node.unevaluatedItems !== void 0)) {
      return withFreshAnnotations(this.annotating(node, base));
    }
    const check = this.plain(node, base);
    return this.dynamic && this.r.isResource(node, base) ? scopedCheck(this.scope, base, check) : check;
  }
  /**
   * The module-level check of a schema that is only a `type` (with annotations), `ALWAYS` for one with no assertion
   * at all; undefined for every other schema. These are the most common subschemas and cost nothing to share.
   */
  bareType(node) {
    let type;
    for (const k in node) {
      if (k === "type")
        type = node.type;
      else if (!NEUTRAL_KEYWORDS.has(k))
        return void 0;
    }
    if (type === void 0)
      return ALWAYS;
    return typeof type === "string" ? TYPE_CHECKS.get(type) : void 0;
  }
  /** Every keyword of `node`, not tracking annotations. */
  plain(node, base) {
    const parts = [];
    const types = node.type === void 0 ? void 0 : Array.isArray(node.type) ? node.type : [node.type];
    const single = types?.length === 1 ? types[0] : void 0;
    let typeInGroup = false;
    if (single === "bytes") {
      parts.push(bytesCheck(number(node.minLength) ?? 0, number(node.maxLength) ?? Number.POSITIVE_INFINITY));
      typeInGroup = true;
    } else {
      const string = this.stringGroup(node, single === "string");
      if (string !== void 0)
        parts.push(string);
      const numeric = single === "number" || single === "integer" || single === "bigint";
      const mode = single === "number" ? 1 : single === "integer" ? 2 : single === "bigint" ? 3 : 0;
      const number2 = this.numberGroup(node, mode);
      if (number2 !== void 0)
        parts.push(number2);
      const object = this.objectGroup(node, base, single === "object");
      if (object !== void 0)
        parts.push(object);
      const array = this.arrayGroup(node, base, single === "array");
      if (array !== void 0)
        parts.push(array);
      typeInGroup = single === "string" && string !== void 0 || numeric && number2 !== void 0 || single === "object" && object !== void 0 || single === "array" && array !== void 0;
    }
    if (types !== void 0 && !typeInGroup)
      parts.unshift(typeCheck(types));
    this.inPlace(node, base, parts);
    return and(parts);
  }
  // The keywords that apply to the value itself, whatever its type.
  inPlace(node, base, parts) {
    if (Array.isArray(node.enum))
      parts.push(enumCheck(node.enum));
    if (Object.hasOwn(node, "const"))
      parts.push(constCheck(node.const));
    if (Array.isArray(node.allOf))
      parts.push(and(node.allOf.map((s) => this.check(s, base))));
    if (Array.isArray(node.anyOf))
      parts.push(this.union(node.anyOf, base, false));
    if (Array.isArray(node.oneOf))
      parts.push(this.union(node.oneOf, base, true));
    if (node.not !== void 0)
      parts.push(notCheck(this.check(node.not, base)));
    if (node.if !== void 0 && (node.then !== void 0 || node.else !== void 0)) {
      const then = node.then === void 0 ? ALWAYS : this.check(node.then, base);
      const otherwise = node.else === void 0 ? ALWAYS : this.check(node.else, base);
      parts.push(ifCheck(this.check(node.if, base), then, otherwise));
    }
    if (typeof node.$ref === "string")
      parts.push(this.ref(node.$ref, base));
    if (this.draft !== "7" && typeof node.$dynamicRef === "string") {
      parts.push(this.dynamicRef(node.$dynamicRef, base));
    }
  }
  union(branches, base, exactlyOne) {
    const checks = /* @__PURE__ */ __name(() => branches.map((s) => this.check(s, base)), "checks");
    return constUnion(branches, exactlyOne) ?? this.tagged(branches, base) ?? (exactlyOne ? oneCheck(checks()) : anyOf(checks()));
  }
  ref(ref, base) {
    const target = this.r.resolve(ref, base);
    const check = this.check(target.node, target.base);
    return this.dynamic && target.base !== base ? scopedCheck(this.scope, target.base, check) : check;
  }
  dynamicRef(ref, base) {
    const resolved = this.bookended(ref, base);
    if (resolved === void 0)
      return this.ref(ref, base);
    const { initial, name } = resolved;
    const fallback = this.check(initial.node, initial.base);
    const lookup = this.dynamicLookup(name, (node, b) => this.check(node, b));
    const scope = this.scope;
    return (v) => {
      for (let i = 0; i < scope.length; i++) {
        const check = lookup(scope[i]);
        if (check !== null)
          return check(v);
      }
      return fallback(v);
    };
  }
  /** The initial target and anchor name of a `$dynamicRef` that resolves dynamically, or undefined for a plain ref. */
  bookended(ref, base) {
    const initial = this.r.resolve(ref, base);
    const uri = resolveUri(ref, base);
    const name = uri.slice(documentOf(uri).length + 1);
    const anchored = isSchemaObject(initial.node) && initial.node.$dynamicAnchor === name;
    if (name === "" || name.startsWith("/") || !anchored)
      return void 0;
    if (!this.dynamic)
      throw RESTART;
    return { initial, name };
  }
  // Resolved at run time against the dynamic scope, so a schema with a bookended $dynamicRef keeps its compiler.
  dynamicLookup(name, compile2) {
    const found = /* @__PURE__ */ new Map();
    return (uri) => {
      const key = `${uri}#${name}`;
      let check = found.get(key);
      if (check === void 0) {
        const target = this.r.dynamicAnchors.get(key);
        check = target === void 0 ? null : compile2(target, this.r.baseOf.get(target) ?? uri);
        found.set(key, check);
      }
      return check;
    };
  }
  /** anyOf/oneOf whose branches are all objects with a distinct required const on one key: the tag picks the branch. */
  tagged(branches, base) {
    if (branches.length < 2)
      return void 0;
    const resolved = [];
    for (const branch of branches) {
      if (!isSchemaObject(branch))
        return void 0;
      const ref = typeof branch.$ref === "string" && Object.keys(branch).length === 1 ? branch.$ref : void 0;
      const node = ref === void 0 ? branch : this.r.resolve(ref, this.r.baseFor(branch, base)).node;
      if (!isSchemaObject(node))
        return void 0;
      resolved.push(node);
    }
    const first = resolved[0].properties;
    if (!isSchemaObject(first))
      return void 0;
    for (const key of Object.keys(first)) {
      const tags = resolved.map((s) => tagOf(s, key));
      if (tags.some((t) => t === void 0) || new Set(tags).size !== tags.length)
        continue;
      return taggedCheck(key, tags, branches.map((s) => this.check(s, base)));
    }
    return void 0;
  }
  stringGroup(node, strict) {
    const min = number(node.minLength) ?? 0;
    const max = number(node.maxLength) ?? Number.POSITIVE_INFINITY;
    const re = typeof node.pattern === "string" ? sharedRegex(node.pattern) : void 0;
    const format = this.formats !== void 0 && typeof node.format === "string" && Object.hasOwn(this.formats, node.format) ? this.formats[node.format] : void 0;
    if (min === 0 && max === Number.POSITIVE_INFINITY && re === void 0 && format === void 0)
      return void 0;
    return stringCheck(strict, min, max, re, format);
  }
  numberGroup(node, mode) {
    const min = bound(node.minimum);
    const max = bound(node.maximum);
    const xmin = bound(node.exclusiveMinimum);
    const xmax = bound(node.exclusiveMaximum);
    const multipleOf = bound(node.multipleOf);
    if ([min, max, xmin, xmax, multipleOf].every((x) => x === void 0))
      return void 0;
    const inf = Number.POSITIVE_INFINITY;
    return numberCheck(mode, min ?? -inf, max ?? inf, xmin ?? -inf, xmax ?? inf, multipleOf);
  }
  objectGroup(node, base, strict) {
    const onlyCore = OBJECT_EXTRAS.every((k) => node[k] === void 0);
    const core = this.objectCore(node, base, onlyCore ? strict ? GUARD_STRICT : GUARD_LOOSE : GUARD_NONE);
    if (core !== void 0 && onlyCore)
      return core;
    const parts = core === void 0 ? [] : [core];
    if (node.propertyNames !== void 0)
      parts.push(propertyNamesCheck(this.check(node.propertyNames, base)));
    const minProperties = number(node.minProperties);
    const maxProperties = number(node.maxProperties);
    if (minProperties !== void 0 || maxProperties !== void 0) {
      parts.push(propertyCountCheck(minProperties ?? 0, maxProperties ?? Number.POSITIVE_INFINITY));
    }
    const dependentRequired = [];
    const dependentSchemas = [];
    if (this.draft !== "7") {
      for (const [k, list] of entries(node.dependentRequired))
        if (Array.isArray(list))
          dependentRequired.push([k, list]);
      for (const [k, s] of entries(node.dependentSchemas))
        dependentSchemas.push([k, this.check(s, base)]);
    }
    for (const [k, d] of entries(node.dependencies)) {
      if (Array.isArray(d))
        dependentRequired.push([k, d]);
      else
        dependentSchemas.push([k, this.check(d, base)]);
    }
    if (dependentRequired.length > 0)
      parts.push(dependentRequiredCheck(dependentRequired));
    if (dependentSchemas.length > 0)
      parts.push(dependentSchemasCheck(dependentSchemas));
    if (parts.length === 0)
      return strict ? IS_OBJECT : void 0;
    return guardObject(and(parts), strict);
  }
  objectCore(node, base, guard) {
    const properties = isSchemaObject(node.properties) ? node.properties : {};
    const required = Array.isArray(node.required) ? node.required.filter((k) => typeof k === "string") : [];
    const patterns = isSchemaObject(node.patternProperties) ? node.patternProperties : {};
    const additional = node.additionalProperties;
    const keys = Object.keys(properties);
    const patternKeys = Object.keys(patterns);
    if (keys.length + required.length + patternKeys.length === 0 && (additional === void 0 || additional === true)) {
      return void 0;
    }
    const entries2 = [];
    for (const k of keys) {
      const check = this.check(properties[k], base);
      const leaf2 = leafOf(check);
      const flags = (leaf2?.[0] ?? 0) | (required.includes(k) ? REQUIRED : 0) | (k in Object.prototype ? INHERITED : 0);
      entries2.push(k, leaf2 === void 0 ? check : leaf2[1], flags);
    }
    const extraRequired = required.filter((k) => !Object.hasOwn(properties, k));
    const pats = patternKeys.map((p) => [sharedRegex(p), this.check(patterns[p], base)]);
    const extra = additional === void 0 || additional === true ? void 0 : this.check(additional, base);
    if (pats.length === 0 && extraRequired.length === 0 && (extra === void 0 || additional === false)) {
      const requiredCount = keys.filter((k) => required.includes(k)).length;
      return declaredObject(entries2, requiredCount, additional === false, guard);
    }
    return openObject(entries2, keys, extraRequired, pats, extra, guard);
  }
  arrayGroup(node, base, strict) {
    let prefix = [];
    let rest;
    if (Array.isArray(node.items)) {
      prefix = node.items;
      rest = node.additionalItems;
    } else {
      if (this.draft !== "7" && Array.isArray(node.prefixItems))
        prefix = node.prefixItems;
      rest = node.items;
    }
    const prefixChecks = prefix.map((s) => this.check(s, base));
    const restCheck = rest === void 0 || rest === true ? void 0 : this.check(rest, base);
    const minItems = number(node.minItems);
    const maxItems = number(node.maxItems);
    if (node.contains === void 0 && node.uniqueItems !== true && (prefixChecks.length > 0 || restCheck !== void 0)) {
      const guard = strict ? GUARD_STRICT : GUARD_LOOSE;
      return listCheck(guard, minItems ?? 0, maxItems ?? Number.POSITIVE_INFINITY, prefixChecks, restCheck);
    }
    const parts = [];
    if (prefixChecks.length > 0 || restCheck !== void 0)
      parts.push(itemsCheck(prefixChecks, restCheck));
    if (minItems !== void 0 || maxItems !== void 0) {
      parts.push(lengthCheck(minItems ?? 0, maxItems ?? Number.POSITIVE_INFINITY));
    }
    if (node.contains !== void 0) {
      const min = this.draft === "7" ? 1 : number(node.minContains) ?? 1;
      const max = this.draft === "7" ? Number.POSITIVE_INFINITY : number(node.maxContains) ?? Number.POSITIVE_INFINITY;
      parts.push(containsCheck(this.check(node.contains, base), min, max));
    }
    if (node.uniqueItems === true)
      parts.push(uniqueCheck);
    if (parts.length === 0)
      return strict ? IS_ARRAY : void 0;
    return guardArray(and(parts), strict);
  }
  /** The annotating check of a schema evaluated in place (only below `unevaluatedProperties`/`unevaluatedItems`). */
  annotating(node, base) {
    if (node === true)
      return ANNOTATING_TRUE;
    if (node === false)
      return ANNOTATING_FALSE;
    if (!isSchemaObject(node))
      throw new Error(`A schema must be an object or a boolean, got ${JSON.stringify(node)}`);
    const cached = this.annotatingCache.get(node);
    if (cached !== void 0)
      return cached;
    const slot = { check: void 0 };
    this.annotatingCache.set(node, indirectAnnotating(slot));
    const check = this.buildAnnotating(node, this.r.baseFor(node, base));
    slot.check = check;
    this.annotatingCache.set(node, check);
    return check;
  }
  buildAnnotating(node, base) {
    const rest = {};
    let annotates = false;
    for (const k of Object.keys(node)) {
      if (ANNOTATING.has(k))
        annotates = true;
      else
        rest[k] = node[k];
    }
    const plain = this.plain(rest, base);
    const parts = [];
    if (annotates)
      this.annotatingParts(node, base, parts);
    const all = parts.length === 0 ? ignoreAnnotations(plain) : annotateAll(plain, parts);
    const own = node.unevaluatedProperties !== void 0 || node.unevaluatedItems !== void 0 ? isolateAnnotations(all) : all;
    return this.dynamic && this.r.isResource(node, base) ? scopedAnnotating(this.scope, base, own) : own;
  }
  annotatingParts(node, base, parts) {
    if (node.properties !== void 0 || node.patternProperties !== void 0 || node.additionalProperties !== void 0) {
      const props = entries(node.properties).map(([k, s]) => [k, this.check(s, base)]);
      const pats = entries(node.patternProperties).map(([p, s]) => [sharedRegex(p), this.check(s, base)]);
      const extra = node.additionalProperties === void 0 ? void 0 : this.check(node.additionalProperties, base);
      parts.push(annotateObject(props, pats, extra));
    }
    if (node.prefixItems !== void 0 || node.items !== void 0 || node.contains !== void 0) {
      const prefix = Array.isArray(node.prefixItems) ? node.prefixItems : Array.isArray(node.items) ? node.items : [];
      const rest = Array.isArray(node.items) ? node.additionalItems : node.items;
      parts.push(annotateArray(prefix.map((s) => this.check(s, base)), rest === void 0 ? void 0 : this.check(rest, base), node.contains === void 0 ? void 0 : this.check(node.contains, base), number(node.minContains) ?? 1, number(node.maxContains) ?? Number.POSITIVE_INFINITY));
    }
    if (Array.isArray(node.allOf))
      for (const s of node.allOf)
        parts.push(this.annotating(s, base));
    if (Array.isArray(node.anyOf))
      parts.push(annotateAny(node.anyOf.map((s) => this.annotating(s, base)), false));
    if (Array.isArray(node.oneOf))
      parts.push(annotateAny(node.oneOf.map((s) => this.annotating(s, base)), true));
    if (node.if !== void 0) {
      const then = node.then === void 0 ? void 0 : this.annotating(node.then, base);
      const otherwise = node.else === void 0 ? void 0 : this.annotating(node.else, base);
      parts.push(annotateIf(this.annotating(node.if, base), then, otherwise));
    }
    if (typeof node.$ref === "string")
      parts.push(this.annotatingRef(node.$ref, base));
    if (typeof node.$dynamicRef === "string")
      parts.push(this.annotatingDynamicRef(node.$dynamicRef, base));
    for (const [k, s] of entries(node.dependentSchemas))
      parts.push(annotateDependent(k, this.annotating(s, base)));
    if (node.unevaluatedProperties !== void 0) {
      parts.push(unevaluatedProperties(this.check(node.unevaluatedProperties, base)));
    }
    if (node.unevaluatedItems !== void 0)
      parts.push(unevaluatedItems(this.check(node.unevaluatedItems, base)));
  }
  annotatingRef(ref, base) {
    const target = this.r.resolve(ref, base);
    const check = this.annotating(target.node, target.base);
    return this.dynamic && target.base !== base ? scopedAnnotating(this.scope, target.base, check) : check;
  }
  annotatingDynamicRef(ref, base) {
    const resolved = this.bookended(ref, base);
    if (resolved === void 0)
      return this.annotatingRef(ref, base);
    const { initial, name } = resolved;
    const fallback = this.annotating(initial.node, initial.base);
    const lookup = this.dynamicLookup(name, (node, b) => this.annotating(node, b));
    const scope = this.scope;
    return (v, a) => {
      for (let i = 0; i < scope.length; i++) {
        const check = lookup(scope[i]);
        if (check !== null)
          return check(v, a);
      }
      return fallback(v, a);
    };
  }
};
var NEUTRAL_KEYWORDS = /* @__PURE__ */ new Set([
  "$schema",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$defs",
  "definitions",
  "contentEncoding",
  "contentMediaType",
  "minContains",
  "maxContains",
  "$vocabulary"
]);
var OBJECT_EXTRAS = [
  "propertyNames",
  "minProperties",
  "maxProperties",
  "dependentRequired",
  "dependentSchemas",
  "dependencies"
];
var ANNOTATING = /* @__PURE__ */ new Set([
  "properties",
  "patternProperties",
  "additionalProperties",
  "prefixItems",
  "items",
  "additionalItems",
  "contains",
  "minContains",
  "maxContains",
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "then",
  "else",
  "$ref",
  "$dynamicRef",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems"
]);
function constUnion(branches, exactlyOne) {
  const values = [];
  for (const branch of branches) {
    if (!isSchemaObject(branch) || !Object.hasOwn(branch, "const"))
      return void 0;
    for (const k of Object.keys(branch))
      if (k !== "const" && !NEUTRAL_KEYWORDS.has(k))
        return void 0;
    if (typeof branch.const === "object" && branch.const !== null)
      return void 0;
    if (exactlyOne && values.includes(branch.const))
      return void 0;
    values.push(branch.const);
  }
  return enumCheck(values);
}
__name(constUnion, "constUnion");
function anyOf(checks) {
  const types = [];
  const rest = [];
  for (const check of checks) {
    const type = BARE_TYPES.get(check);
    if (type === void 0)
      rest.push(check);
    else
      types.push(type);
  }
  return types.length === 0 ? anyCheck(rest) : maskedAnyCheck(typeMask(types), rest);
}
__name(anyOf, "anyOf");
var BARE_TYPES = new Map([...TYPE_CHECKS].map(([type, check]) => [check, type]));
function tagOf(branch, key) {
  const properties = branch.properties;
  if (branch.type !== "object" || !Array.isArray(branch.required) || !branch.required.includes(key))
    return void 0;
  const tag = isSchemaObject(properties) ? properties[key] : void 0;
  if (!isSchemaObject(tag) || !Object.hasOwn(tag, "const"))
    return void 0;
  return typeof tag.const === "object" && tag.const !== null ? void 0 : tag.const;
}
__name(tagOf, "tagOf");
function bound(value) {
  return typeof value === "number" || typeof value === "bigint" ? value : void 0;
}
__name(bound, "bound");
function number(value) {
  return typeof value === "number" ? value : void 0;
}
__name(number, "number");
function entries(value) {
  return isSchemaObject(value) ? Object.entries(value) : [];
}
__name(entries, "entries");

// node_modules/@earendil-works/pi-schema/dist/explain.js
var Explainer = class {
  static {
    __name(this, "Explainer");
  }
  c;
  schema;
  /**
   * The errors of `$ref` targets for object values, within one errors() call: a recursive union explains each branch
   * to pick the one to blame, and every branch would explain the same children again, exponentially in the depth.
   */
  memo = void 0;
  constructor(compiler2, schema) {
    this.c = compiler2;
    this.schema = schema;
    compiler2.root();
  }
  /** The errors of `value`, at least one (`value` failed the check). */
  errors(value) {
    const out = [];
    try {
      this.walk(this.schema, this.c.r.rootBase, value, "", out);
    } finally {
      this.memo = void 0;
    }
    if (out.length === 0)
      out.push({ path: "", keyword: "schema", message: "invalid" });
    return out;
  }
  ok(node, base, v) {
    return this.c.check(node, base)(v);
  }
  // For $dynamicRef schemas this check runs outside the original dynamic scope, so their errors are approximate.
  walk(node, base, v, path, out) {
    if (node === true)
      return;
    if (node === false) {
      out.push({ path, keyword: "false", message: "no value is allowed here" });
      return;
    }
    if (!isSchemaObject(node))
      return;
    const b = this.c.r.baseFor(node, base);
    if (this.ok(node, b, v))
      return;
    const start = out.length;
    const push = /* @__PURE__ */ __name((keyword, message, at = path) => {
      out.push({ path: at, keyword, message });
    }, "push");
    if (this.c.draft === "7" && typeof node.$ref === "string") {
      this.walkRef(node.$ref, b, v, path, out);
      return;
    }
    if (node.type !== void 0) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      const checks = types.map((t) => (typeof t === "string" ? TYPE_CHECKS.get(t) : void 0) ?? NEVER);
      if (!checks.some((check) => check(v))) {
        push("type", `expected ${types.join(" or ")}, got ${typeName(v)}`);
        return;
      }
    }
    if (Array.isArray(node.enum) && !enumCheck(node.enum)(v))
      push("enum", `expected one of ${listValues(node.enum)}`);
    if (Object.hasOwn(node, "const") && !constCheck(node.const)(v))
      push("const", `expected ${JSON.stringify(node.const)}`);
    if (typeof v === "string" && node.type !== "bytes")
      this.walkString(node, v, push);
    if (v instanceof Uint8Array && node.type === "bytes")
      this.walkBytes(node, v, push);
    if (typeof v === "number" || typeof v === "bigint")
      this.walkNumber(node, v, push);
    if (isObject(v))
      this.walkObject(node, b, v, path, out, push);
    if (Array.isArray(v))
      this.walkArray(node, b, v, path, out, push);
    if (Array.isArray(node.allOf))
      for (const s of node.allOf)
        this.walk(s, b, v, path, out);
    if (Array.isArray(node.anyOf))
      this.walkUnion(node.anyOf, b, v, path, out, false);
    if (Array.isArray(node.oneOf))
      this.walkUnion(node.oneOf, b, v, path, out, true);
    if (node.not !== void 0 && this.ok(node.not, b, v))
      push("not", "must not match the schema in not");
    if (node.if !== void 0) {
      const branch = this.ok(node.if, b, v) ? node.then : node.else;
      if (branch !== void 0)
        this.walk(branch, b, v, path, out);
    }
    if (typeof node.$ref === "string")
      this.walkRef(node.$ref, b, v, path, out);
    if (out.length === start && (node.unevaluatedProperties !== void 0 || node.unevaluatedItems !== void 0)) {
      this.walkUnevaluated(node, b, v, path, out);
    }
    if (out.length === start && typeof node.$dynamicRef === "string") {
      push("$dynamicRef", "does not match the dynamically referenced schema");
    }
  }
  walkRef(ref, base, v, path, out) {
    const target = this.c.r.resolve(ref, base);
    if (target.node === false && this.c.r.isUnresolved(ref, base)) {
      out.push({ path, keyword: "$ref", message: `unresolved reference ${ref}` });
      return;
    }
    if (!isSchemaObject(target.node) || typeof v !== "object" || v === null) {
      this.walk(target.node, target.base, v, path, out);
      return;
    }
    this.memo ??= /* @__PURE__ */ new Map();
    let values = this.memo.get(target.node);
    const known = values?.get(v);
    if (known !== void 0 && known.path === path) {
      out.push(...known.errors);
      return;
    }
    const errors = [];
    this.walk(target.node, target.base, v, path, errors);
    if (values === void 0) {
      values = /* @__PURE__ */ new Map();
      this.memo.set(target.node, values);
    }
    values.set(v, { path, errors });
    out.push(...errors);
  }
  walkString(node, v, push) {
    const n = codePoints(v);
    if (typeof node.minLength === "number" && n < node.minLength) {
      push("minLength", `expected at least ${node.minLength} characters`);
    }
    if (typeof node.maxLength === "number" && n > node.maxLength) {
      push("maxLength", `expected at most ${node.maxLength} characters`);
    }
    if (typeof node.pattern === "string" && !sharedRegex(node.pattern).test(v)) {
      push("pattern", `expected to match ${node.pattern}`);
    }
    const formats2 = this.c.formats;
    const format = formats2 !== void 0 && typeof node.format === "string" && Object.hasOwn(formats2, node.format) ? formats2[node.format] : void 0;
    if (format !== void 0 && !format(v))
      push("format", `expected format ${node.format}`);
  }
  walkBytes(node, v, push) {
    if (typeof node.minLength === "number" && v.length < node.minLength) {
      push("minLength", `expected at least ${node.minLength} bytes`);
    }
    if (typeof node.maxLength === "number" && v.length > node.maxLength) {
      push("maxLength", `expected at most ${node.maxLength} bytes`);
    }
  }
  // Numbers and bigints alike: bounds of either kind compare with values of either kind.
  walkNumber(node, v, push) {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = node;
    if (isBound(minimum) && v < minimum)
      push("minimum", `expected >= ${minimum}`);
    if (isBound(maximum) && v > maximum)
      push("maximum", `expected <= ${maximum}`);
    if (isBound(exclusiveMinimum) && v <= exclusiveMinimum)
      push("exclusiveMinimum", `expected > ${exclusiveMinimum}`);
    if (isBound(exclusiveMaximum) && v >= exclusiveMaximum)
      push("exclusiveMaximum", `expected < ${exclusiveMaximum}`);
    if (isBound(multipleOf) && !isMultiple(v, multipleOf))
      push("multipleOf", `expected a multiple of ${multipleOf}`);
  }
  walkObject(node, b, v, path, out, push) {
    const properties = isSchemaObject(node.properties) ? node.properties : {};
    const required = Array.isArray(node.required) ? node.required : [];
    for (const k of required) {
      if (typeof k !== "string")
        continue;
      const accepted = v[k] === void 0 && Object.hasOwn(properties, k) && this.ok(properties[k], b, void 0);
      if (!Object.hasOwn(v, k) || v[k] === void 0 && !accepted)
        push("required", "missing", pointer(path, k));
    }
    for (const k of Object.keys(properties)) {
      if (Object.hasOwn(v, k) && v[k] !== void 0)
        this.walk(properties[k], b, v[k], pointer(path, k), out);
    }
    const patterns = isSchemaObject(node.patternProperties) ? Object.entries(node.patternProperties) : [];
    for (const k of Object.keys(v)) {
      let matched = Object.hasOwn(properties, k);
      for (const [p, s] of patterns) {
        if (sharedRegex(p).test(k)) {
          matched = true;
          this.walk(s, b, v[k], pointer(path, k), out);
        }
      }
      if (!matched && node.additionalProperties !== void 0) {
        if (node.additionalProperties === false)
          push("additionalProperties", "unknown field", pointer(path, k));
        else
          this.walk(node.additionalProperties, b, v[k], pointer(path, k), out);
      }
      if (node.propertyNames !== void 0 && !this.ok(node.propertyNames, b, k)) {
        push("propertyNames", "invalid property name", pointer(path, k));
      }
    }
    const count = Object.keys(v).length;
    if (typeof node.minProperties === "number" && count < node.minProperties) {
      push("minProperties", `expected at least ${node.minProperties} properties`);
    }
    if (typeof node.maxProperties === "number" && count > node.maxProperties) {
      push("maxProperties", `expected at most ${node.maxProperties} properties`);
    }
    const dependencies = {
      ...this.c.draft === "7" || !isSchemaObject(node.dependentRequired) ? {} : node.dependentRequired,
      ...isSchemaObject(node.dependencies) ? node.dependencies : {}
    };
    for (const [k, d] of Object.entries(dependencies)) {
      if (!Object.hasOwn(v, k))
        continue;
      if (!Array.isArray(d))
        this.walk(d, b, v, path, out);
      else
        for (const r of d)
          if (!Object.hasOwn(v, r))
            push("dependentRequired", `required when ${k} is present`, pointer(path, r));
    }
    if (this.c.draft !== "7" && isSchemaObject(node.dependentSchemas)) {
      for (const [k, s] of Object.entries(node.dependentSchemas))
        if (Object.hasOwn(v, k))
          this.walk(s, b, v, path, out);
    }
  }
  walkArray(node, b, v, path, out, push) {
    let prefix = [];
    let rest;
    if (Array.isArray(node.items)) {
      prefix = node.items;
      rest = node.additionalItems;
    } else {
      if (this.c.draft !== "7" && Array.isArray(node.prefixItems))
        prefix = node.prefixItems;
      rest = node.items;
    }
    for (let i = 0; i < v.length; i++) {
      const s = i < prefix.length ? prefix[i] : rest;
      if (s !== void 0)
        this.walk(s, b, v[i], `${path}/${i}`, out);
    }
    if (typeof node.minItems === "number" && v.length < node.minItems) {
      push("minItems", `expected at least ${node.minItems} items`);
    }
    if (typeof node.maxItems === "number" && v.length > node.maxItems) {
      push("maxItems", `expected at most ${node.maxItems} items`);
    }
    if (node.uniqueItems === true && !uniqueCheck(v))
      push("uniqueItems", "expected unique items");
    if (node.contains !== void 0) {
      const draft7 = this.c.draft === "7";
      const min = draft7 || typeof node.minContains !== "number" ? 1 : node.minContains;
      const max = draft7 || typeof node.maxContains !== "number" ? Number.POSITIVE_INFINITY : node.maxContains;
      if (!containsCheck(this.c.check(node.contains, b), min, max)(v)) {
        push("contains", containsMessage(min, max));
      }
    }
  }
  walkUnion(branches, b, v, path, out, exactlyOne) {
    const matches = branches.filter((s) => this.ok(s, b, v)).length;
    if (matches === 1 || !exactlyOne && matches > 0)
      return;
    const keyword = exactlyOne ? "oneOf" : "anyOf";
    if (matches > 1) {
      out.push({ path, keyword, message: "matches more than one alternative" });
      return;
    }
    const tag = this.tagOf(branches, b);
    if (tag !== void 0 && isObject(v)) {
      const i = tag.values.indexOf(v[tag.key]);
      if (i < 0)
        out.push({
          path: pointer(path, tag.key),
          keyword,
          message: `expected one of ${listValues(tag.values)}`
        });
      else
        this.walk(branches[i], b, v, path, out);
      return;
    }
    let best;
    for (const s of branches) {
      const errors = [];
      this.walk(s, b, v, path, errors);
      if (errors.length === 0)
        continue;
      const declared = isObject(v) ? this.declaredKeys(s, b, v) : 0;
      const better = best === void 0 || declared > best.declared || declared === best.declared && errors[0].path.length > best.errors[0].path.length;
      if (better)
        best = { errors, declared };
    }
    out.push(...best?.errors ?? [{ path, keyword, message: "matches no alternative" }]);
  }
  /** How many of the keys of `v` the branch `s` (through a `$ref`) declares in `properties`. */
  declaredKeys(s, b, v) {
    const node = isSchemaObject(s) && typeof s.$ref === "string" ? this.c.r.resolve(s.$ref, this.c.r.baseFor(s, b)).node : s;
    const properties = isSchemaObject(node) && isSchemaObject(node.properties) ? node.properties : {};
    return Object.keys(v).filter((k) => Object.hasOwn(properties, k)).length;
  }
  tagOf(branches, b) {
    const resolved = branches.map((s) => isSchemaObject(s) && typeof s.$ref === "string" ? this.c.r.resolve(s.$ref, this.c.r.baseFor(s, b)).node : s);
    const first = resolved[0];
    if (!isSchemaObject(first) || !isSchemaObject(first.properties))
      return void 0;
    for (const key of Object.keys(first.properties)) {
      const values = resolved.map((s) => {
        const tag = isSchemaObject(s) && isSchemaObject(s.properties) ? s.properties[key] : void 0;
        return isSchemaObject(tag) ? tag.const : void 0;
      });
      const primitive = values.every((x) => x !== void 0 && (typeof x !== "object" || x === null));
      if (primitive && new Set(values).size === values.length)
        return { key, values };
    }
    return void 0;
  }
  walkUnevaluated(node, b, v, path, out) {
    const { unevaluatedProperties: unevaluatedProperties2, unevaluatedItems: unevaluatedItems2, $id: _id, ...rest } = node;
    const a = newAnnotations();
    this.c.annotating(rest, b)(v, a);
    if (isObject(v) && unevaluatedProperties2 !== void 0 && !a.allProps) {
      for (const k of Object.keys(v)) {
        if (a.props?.has(k))
          continue;
        if (unevaluatedProperties2 === false) {
          out.push({ path: pointer(path, k), keyword: "unevaluatedProperties", message: "unknown field" });
        } else
          this.walk(unevaluatedProperties2, b, v[k], pointer(path, k), out);
      }
    }
    if (Array.isArray(v) && unevaluatedItems2 !== void 0 && !a.allItems) {
      for (let i = a.items; i < v.length; i++) {
        if (a.indexes?.has(i))
          continue;
        if (unevaluatedItems2 === false) {
          out.push({ path: `${path}/${i}`, keyword: "unevaluatedItems", message: "unexpected item" });
        } else
          this.walk(unevaluatedItems2, b, v[i], `${path}/${i}`, out);
      }
    }
  }
};
var LISTED_VALUES = 20;
function listValues(values) {
  if (values.length <= LISTED_VALUES)
    return JSON.stringify(values);
  const listed = JSON.stringify(values.slice(0, LISTED_VALUES));
  return `${listed.slice(0, -1)}, ... and ${values.length - LISTED_VALUES} more]`;
}
__name(listValues, "listValues");
function containsMessage(min, max) {
  if (max === Number.POSITIVE_INFINITY)
    return `expected at least ${min} matching ${min === 1 ? "item" : "items"}`;
  if (min === 0)
    return `expected at most ${max} matching ${max === 1 ? "item" : "items"}`;
  return `expected between ${min} and ${max} matching items`;
}
__name(containsMessage, "containsMessage");
function isBound(value) {
  return typeof value === "number" || typeof value === "bigint";
}
__name(isBound, "isBound");
function pointer(path, key) {
  return `${path}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
}
__name(pointer, "pointer");
function typeName(v) {
  if (v === null)
    return "null";
  if (Array.isArray(v))
    return "array";
  if (v instanceof Uint8Array)
    return "bytes";
  if (typeof v === "bigint")
    return "bigint";
  if (typeof v === "number" && Number.isInteger(v))
    return "integer";
  if (typeof v === "number" && !Number.isFinite(v))
    return String(v);
  return typeof v;
}
__name(typeName, "typeName");

// node_modules/@earendil-works/pi-schema/dist/validator.js
function compile(schema, options = NO_OPTIONS) {
  const check = compileCheck(schema, options);
  return options.coerce === true ? new CoercingValidator(schema, options, check) : new Validator(schema, options, check);
}
__name(compile, "compile");
var NO_OPTIONS = Object.freeze({});
var Validator = class {
  static {
    __name(this, "Validator");
  }
  /** Whether `value` is valid. A plain function: it may be passed around without its validator. */
  check;
  schema;
  options;
  explainer = void 0;
  constructor(schema, options, check) {
    this.check = check;
    this.schema = schema;
    this.options = options;
  }
  /**
   * Why `value` is invalid: one error per failing keyword, `[]` when it is valid. Built on the first failure and
   * kept, so a validator whose values always pass never pays for it.
   */
  errors(value) {
    if (this.check(value))
      return [];
    this.explainer ??= new Explainer(compiler(this.schema, this.options), this.schema);
    return this.explainer.errors(value);
  }
  /**
   * `value` itself when it is valid, else its errors: check() and errors() in one result, without coercion.
   *
   * Not TypeBox's `Value.Parse`, which also clones, fills defaults, converts and strips undeclared properties before
   * it checks. This only checks: the strict replacement where `Value.Parse` is used to validate (its other steps
   * change nothing for a valid value of a schema without defaults or extra properties). Use `parse()` with
   * `coerce: true` for conversion.
   */
  validate(value) {
    return this.check(value) ? { ok: true, value } : { ok: false, errors: this.errors(value) };
  }
};
var CoercingValidator = class extends Validator {
  static {
    __name(this, "CoercingValidator");
  }
  coercer = void 0;
  /**
   * `value` coerced towards the schema: numeric strings to numbers, `"true"` to `true`, a single value to a one-item
   * array, an optional `null` dropped, the first union branch the value converts to (the README lists every rule).
   * Only the changed paths are copied; `value` comes back itself when nothing changes, and is never modified. Values
   * that cannot be coerced stay as they are. The rules are built on the first call.
   */
  coerce(value) {
    this.coercer ??= new Coercer(compiler(this.schema, this.options), this.schema);
    return this.coercer.coerce(value);
  }
  /** Coerces `value`, then checks it: the coerced value when it is valid, else its errors. */
  parse(value) {
    return this.validate(this.coerce(value));
  }
};
function compileCheck(schema, options) {
  return compiler(schema, options).root();
}
__name(compileCheck, "compileCheck");
function compiler(schema, options) {
  const plain = new Compiler(schema, options, false);
  try {
    plain.root();
    return plain;
  } catch (error) {
    if (error !== RESTART)
      throw error;
    return new Compiler(schema, options, true);
  }
}
__name(compiler, "compiler");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/date.js
var DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
var DATE = /^(\d\d\d\d)-(\d\d)-(\d\d)$/;
function IsLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
__name(IsLeapYear, "IsLeapYear");
function IsDate(value) {
  const matches = DATE.exec(value);
  if (!matches)
    return false;
  const year = +matches[1];
  const month = +matches[2];
  const day = +matches[3];
  return month >= 1 && month <= 12 && day >= 1 && day <= (month === 2 && IsLeapYear(year) ? 29 : DAYS[month]);
}
__name(IsDate, "IsDate");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/time.js
var TIME = /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:([Zz])|([+-])(\d\d):(\d\d))?$/;
function IsTime(value, strictTimeZone = true) {
  const matches = TIME.exec(value);
  if (!matches)
    return false;
  if (strictTimeZone && !matches[4] && !matches[5])
    return false;
  const hr = +matches[1];
  const min = +matches[2];
  const sec = +matches[3];
  if (hr > 23 || min > 59 || sec > 60)
    return false;
  if (matches[5]) {
    const tzH2 = +matches[6];
    const tzM2 = +matches[7];
    if (tzH2 > 23 || tzM2 > 59)
      return false;
  }
  if (sec < 60)
    return true;
  const tzSign = matches[5] === "-" ? -1 : 1;
  const tzH = +(matches[6] || 0);
  const tzM = +(matches[7] || 0);
  const totalUtcMin = hr * 60 + min - tzSign * (tzH * 60 + tzM);
  return (totalUtcMin % 1440 + 1440) % 1440 === 1439;
}
__name(IsTime, "IsTime");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/date_time.js
function IsDateTime(value) {
  const dateTime = value.split(/T/i);
  return dateTime.length === 2 && IsDate(dateTime[0]) && IsTime(dateTime[1]);
}
__name(IsDateTime, "IsDateTime");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/duration.js
var Duration = /^P((\d+Y(\d+M(\d+D)?)?|\d+M(\d+D)?|\d+D)(T(\d+H(\d+M(\d+S)?)?|\d+M(\d+S)?|\d+S))?|T(\d+H(\d+M(\d+S)?)?|\d+M(\d+S)?|\d+S)|\d+W)$/;
function IsDuration(value) {
  return Duration.test(value);
}
__name(IsDuration, "IsDuration");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/email.js
var Email = /^(?:[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*|"(?:[^"\\]|\\[\x20-\x7e])*")@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[(?:IPv6:[a-f0-9:]+|(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3})\])$/i;
function IsEmail(value) {
  return Email.test(value);
}
__name(IsEmail, "IsEmail");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/pattern/pattern.js
var RE_RULE_HYPHEN_PLACEMENT = /^(?!-).*(?<!-)$/;
var RE_RULE_NOT_RESERVED_ACE = /^(?!..--)/;
var RE_ASCII_LDH = /^[a-zA-Z0-9-]*$/;
var RE_NON_ASCII = /[^\p{ASCII}]/u;
var RE_ASCII_DIGIT = /[0-9]/;
var RE_ARABIC_INDIC_DIGIT = /[\u{0660}-\u{0669}]/u;
var RE_EXT_ARABIC_INDIC_DIGIT = /[\u{06f0}-\u{06f9}]/u;
var RE_COMMON_SEPARATOR = /[\u{002e}\u{002c}\u{003a}\u{002f}]/u;
var RE_EUROPEAN_SEPARATOR = /[\u{002d}\u{002b}]/u;
var RE_MARK_NONSPACING = /\p{Mn}/u;
var RE_MARK_SPACING_COMBINING = /\p{Mc}/u;
var RE_COMBINING_MARK = /[\p{Mn}\p{Mc}\p{Me}]/u;
var RE_LETTER = /\p{L}/u;
var RE_NUMBER_DECIMAL = /\p{Nd}/u;
var RE_SCRIPT_GREEK = /\p{Script=Greek}/u;
var RE_SCRIPT_HEBREW = /\p{Script=Hebrew}/u;
var RE_SCRIPT_JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
var RE_SCRIPT_ARABIC_LETTER = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Mandaic}]/u;
var RE_VIRAMA = /[\u{094d}\u{09cd}\u{0a4d}\u{0acd}\u{0b4d}\u{0bcd}\u{0c4d}\u{0ccd}\u{0d3b}\u{0d3c}\u{0d4d}\u{0dca}\u{1b44}\u{1baa}\u{1bab}\u{a9c0}\u{11046}\u{1107f}\u{110b9}\u{11133}\u{11134}\u{111c0}\u{11235}\u{1134d}\u{11442}\u{114c2}\u{115bf}\u{1163f}\u{116b6}\u{11c3f}\u{11d44}\u{11d45}]/u;
var RE_RFC5892_DISALLOWED = /[\u{0640}\u{07fa}\u{302e}\u{302f}\u{3031}\u{3032}\u{3033}\u{3034}\u{3035}\u{303b}]/u;
var RE_CONTEXTO_EXCEPTIONS = /[\u{00b7}\u{0375}\u{05f3}\u{05f4}\u{200c}\u{200d}\u{30fb}]/u;
var RE_PVALID_EXCEPTIONS = /[\u{00df}\u{03c2}\u{06fd}\u{06fe}\u{0f0b}\u{3007}]/u;
var RE_EUROPEAN_NUMBER = new RegExp([RE_ASCII_DIGIT, RE_EXT_ARABIC_INDIC_DIGIT].map((regexp) => regexp.source).join("|"), "u");
var RE_PERMITTED_CATEGORY = new RegExp([
  RE_LETTER,
  RE_EUROPEAN_SEPARATOR,
  RE_COMMON_SEPARATOR,
  RE_NUMBER_DECIMAL,
  RE_MARK_NONSPACING,
  RE_MARK_SPACING_COMBINING,
  RE_CONTEXTO_EXCEPTIONS,
  RE_PVALID_EXCEPTIONS
].map((regexp) => regexp.source).join("|"), "u");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/label/ascii.js
function IsAsciiLabel(value) {
  return RE_RULE_HYPHEN_PLACEMENT.test(value) && RE_RULE_NOT_RESERVED_ACE.test(value) && RE_ASCII_LDH.test(value);
}
__name(IsAsciiLabel, "IsAsciiLabel");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/format/puny.js
var PUNYCODE_BASE = 36;
var PUNYCODE_TMIN = 1;
var PUNYCODE_TMAX = 26;
var PUNYCODE_SKEW = 38;
var PUNYCODE_DAMP = 700;
var PUNYCODE_INITIAL_BIAS = 72;
var PUNYCODE_INITIAL_N = 128;
function ThrowDontCare() {
  throw null;
}
__name(ThrowDontCare, "ThrowDontCare");
function IsAcePrefixed(value) {
  return value.toLowerCase().startsWith("xn--");
}
__name(IsAcePrefixed, "IsAcePrefixed");
function Adapt(delta, numPoints, firstTime) {
  delta = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : delta >> 1;
  delta += Math.floor(delta / numPoints);
  let k = 0;
  while (delta > (PUNYCODE_BASE - PUNYCODE_TMIN) * PUNYCODE_TMAX >> 1) {
    delta = Math.floor(delta / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return k + Math.floor((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * delta / (delta + PUNYCODE_SKEW));
}
__name(Adapt, "Adapt");
function Decode(value) {
  const output = [];
  let n = PUNYCODE_INITIAL_N;
  let i = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  const delimIdx = value.lastIndexOf("-");
  if (delimIdx > 0) {
    for (let j = 0; j < delimIdx; j++) {
      const cp = value.charCodeAt(j);
      if (cp >= 128)
        ThrowDontCare();
      output.push(cp);
    }
  }
  let inIdx = delimIdx < 0 ? 0 : delimIdx + 1;
  while (inIdx < value.length) {
    const oldi = i;
    let w = 1;
    let k = PUNYCODE_BASE;
    while (true) {
      if (inIdx >= value.length)
        ThrowDontCare();
      const ch = value.charCodeAt(inIdx++);
      let digit;
      if (ch >= 97 && ch <= 122)
        digit = ch - 97;
      else if (ch >= 48 && ch <= 57)
        digit = ch - 48 + 26;
      else
        ThrowDontCare();
      i += digit * w;
      const t = k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
      if (digit < t)
        break;
      w *= PUNYCODE_BASE - t;
      k += PUNYCODE_BASE;
    }
    const outLen = output.length + 1;
    bias = Adapt(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    output.splice(i, 0, n);
    i++;
  }
  return String.fromCodePoint(...output);
}
__name(Decode, "Decode");
function DigitToChar(digit) {
  return digit < 26 ? String.fromCharCode(digit + 97) : String.fromCharCode(digit - 26 + 48);
}
__name(DigitToChar, "DigitToChar");
var RE_REPLACE_NON_ASCII = new RegExp(RE_NON_ASCII.source, "gu");
function Encode(input) {
  const basic = input.replace(RE_REPLACE_NON_ASCII, "");
  const basicLength = basic.length;
  const result = basicLength > 0 ? [basic, "-"] : [];
  const codePoints2 = Array.from(input, (char) => char.codePointAt(0));
  let n = PUNYCODE_INITIAL_N;
  let delta = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  let handledCPCount = basicLength;
  while (handledCPCount < codePoints2.length) {
    let m = Infinity;
    for (const cp of codePoints2) {
      if (cp >= n && cp < m)
        m = cp;
    }
    delta += (m - n) * (handledCPCount + 1);
    n = m;
    for (const cp of codePoints2) {
      if (cp < n)
        delta++;
      if (cp === n) {
        let q = delta;
        for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
          const t = k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
          if (q < t)
            break;
          const digit = t + (q - t) % (PUNYCODE_BASE - t);
          result.push(DigitToChar(digit));
          q = Math.floor((q - t) / (PUNYCODE_BASE - t));
        }
        result.push(DigitToChar(q));
        bias = Adapt(delta, handledCPCount + 1, handledCPCount === basicLength);
        delta = 0;
        handledCPCount++;
      }
    }
    delta++;
    n++;
  }
  return result.join("");
}
__name(Encode, "Encode");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/format/bidi.js
var RE_RTL_ALLOWED = /^(?:R|AL|AN|EN|ES|CS|ET|ON|BN|NSM)$/;
var RE_LTR_ALLOWED = /^(?:L|EN|ES|CS|ET|ON|BN|NSM)$/;
var RE_RTL_CLASSES = /^(?:R|AL|AN)$/;
function HasBidiChars(value) {
  if (IsAcePrefixed(value)) {
    try {
      return HasRightToLeftCharacters(Decode(value.slice(4).toLowerCase()));
    } catch {
      return false;
    }
  }
  return HasRightToLeftCharacters(value);
}
__name(HasBidiChars, "HasBidiChars");
function GetBidiClass(codePoint) {
  const char = String.fromCodePoint(codePoint);
  return RE_EUROPEAN_NUMBER.test(char) ? "EN" : RE_ARABIC_INDIC_DIGIT.test(char) ? "AN" : (
    // Pattern.RE_EUROPEAN_SEPARATOR.test(char) ? 'ES' : // (no-spec-coverage)
    // Pattern.RE_COMMON_SEPARATOR.test(char) ? 'CS' : // (no-spec-coverage)
    RE_MARK_NONSPACING.test(char) ? "NSM" : RE_SCRIPT_HEBREW.test(char) ? "R" : RE_SCRIPT_ARABIC_LETTER.test(char) ? "AL" : RE_LETTER.test(char) ? "L" : "ON"
  );
}
__name(GetBidiClass, "GetBidiClass");
function HasRightToLeftCharacters(value) {
  for (const ch of value)
    if (RE_RTL_CLASSES.test(GetBidiClass(ch.codePointAt(0))))
      return true;
  return false;
}
__name(HasRightToLeftCharacters, "HasRightToLeftCharacters");
function SatisfiesBidiRule(value) {
  let isRtl = false;
  let allowed = RE_LTR_ALLOWED;
  let sawEN = false;
  let sawAN = false;
  let isFirst = true;
  for (const ch of value) {
    const bidiClass = GetBidiClass(ch.codePointAt(0));
    if (isFirst) {
      if (bidiClass !== "L" && bidiClass !== "R" && bidiClass !== "AL")
        return false;
      isRtl = bidiClass === "R" || bidiClass === "AL";
      allowed = isRtl ? RE_RTL_ALLOWED : RE_LTR_ALLOWED;
      isFirst = false;
    }
    if (!allowed.test(bidiClass))
      return false;
    if (bidiClass === "EN")
      sawEN = true;
    else if (bidiClass === "AN")
      sawAN = true;
  }
  if (isRtl && sawEN && sawAN)
    return false;
  return true;
}
__name(SatisfiesBidiRule, "SatisfiesBidiRule");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/label/unicode.js
function ExceedsMaxALabelLength(value) {
  return RE_NON_ASCII.test(value) && Encode(value).length + 4 > 63;
}
__name(ExceedsMaxALabelLength, "ExceedsMaxALabelLength");
function HasInvalidHyphens(chars) {
  if (chars[0] === "-" || chars[chars.length - 1] === "-")
    return true;
  return chars.slice(2).join("").startsWith("--");
}
__name(HasInvalidHyphens, "HasInvalidHyphens");
function IsUnicodeLabel(value) {
  if (ExceedsMaxALabelLength(value))
    return false;
  if (HasRightToLeftCharacters(value) && !SatisfiesBidiRule(value))
    return false;
  const chars = [...value];
  const codePoints2 = chars.map((c) => c.codePointAt(0));
  const length = codePoints2.length;
  if (HasInvalidHyphens(chars))
    return false;
  if (RE_COMBINING_MARK.test(chars[0]))
    return false;
  let hasJapanese = false;
  for (let i = 0; i < length; i++) {
    const codePoint = codePoints2[i];
    const char = chars[i];
    if (RE_RFC5892_DISALLOWED.test(char))
      return false;
    if (!RE_PERMITTED_CATEGORY.test(char))
      return false;
    if (RE_SCRIPT_JAPANESE.test(char))
      hasJapanese = true;
    const prev = codePoints2[i - 1], next = codePoints2[i + 1];
    switch (codePoint) {
      case 183:
        if (prev !== 108 || next !== 108)
          return false;
        break;
      // MIDDLE DOT (Catalan)
      case 885:
        if (!next || !RE_SCRIPT_GREEK.test(chars[i + 1]))
          return false;
        break;
      // Greek KERAIA
      case 1523:
      case 1524:
        if (!prev || !RE_SCRIPT_HEBREW.test(chars[i - 1]))
          return false;
        break;
      // Hebrew GERESH
      case 8204:
        if (!prev || prev < 128 && !RE_VIRAMA.test(chars[i - 1]))
          return false;
        break;
      case 8205:
        if (!prev || !RE_VIRAMA.test(chars[i - 1]))
          return false;
        break;
      case 12539:
        break;
    }
  }
  if (value.includes("\u30FB") && !hasJapanese)
    return false;
  return true;
}
__name(IsUnicodeLabel, "IsUnicodeLabel");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/label/puny.js
function IsPunyLabel(value) {
  if (!IsAcePrefixed(value))
    return false;
  try {
    const body = value.slice(4).toLowerCase();
    if (body.lastIndexOf("-") === 0)
      return false;
    const decoded = Decode(body);
    if (!RE_NON_ASCII.test(decoded))
      return false;
    return IsUnicodeLabel(decoded);
  } catch {
    return false;
  }
}
__name(IsPunyLabel, "IsPunyLabel");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/hostname.js
function IsValidLabelLength(value) {
  return value.length > 0 && value.length <= 63;
}
__name(IsValidLabelLength, "IsValidLabelLength");
function IsLabel(value) {
  return IsValidLabelLength(value) && (IsPunyLabel(value) || IsAsciiLabel(value));
}
__name(IsLabel, "IsLabel");
function IsHostname(value) {
  if (value.length === 0 || value.length > 253)
    return false;
  if (value.charCodeAt(value.length - 1) === 46)
    return false;
  return value.split(".").every((label) => IsLabel(label));
}
__name(IsHostname, "IsHostname");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idna/idn-hostname.js
function IsValidLabelLength2(value) {
  return value.length > 0 && value.length <= 63;
}
__name(IsValidLabelLength2, "IsValidLabelLength");
function IsLabel2(value) {
  return IsValidLabelLength2(value) && (IsPunyLabel(value) || IsUnicodeLabel(value));
}
__name(IsLabel2, "IsLabel");
function NormalizeHostname(value) {
  return value.replace(/[\uff01-\uff5e]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 65248)).normalize("NFC").replace(/[\u00ad\u034f\u180b-\u180d\u200b\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, "").replace(/[\u002E\u3002\uFF0E\uFF61]/g, ".");
}
__name(NormalizeHostname, "NormalizeHostname");
function IsIdnHostname(value) {
  if (value.length === 0 || value.includes(" "))
    return false;
  const normalized = NormalizeHostname(value);
  if (normalized.length > 253)
    return false;
  const labels = normalized.split(".");
  const hasBidiChars = labels.some((label) => HasBidiChars(label));
  return labels.every((label) => IsLabel2(label) && (!hasBidiChars || SatisfiesBidiRule(label)));
}
__name(IsIdnHostname, "IsIdnHostname");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/hostname.js
function IsHostname2(value) {
  return IsHostname(value);
}
__name(IsHostname2, "IsHostname");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idn_email.js
var IdnEmail = /^(?:[A-Za-z0-9!#$%&'*+/=?^_`{|}~\u{0080}-\u{10FFFF}-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~\u{0080}-\u{10FFFF}-]+)*|"(?:[^"\\]|\\.)*")@[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})(?<!-)(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})(?<!-))*$/iu;
function IsIdnEmail(value) {
  return IdnEmail.test(value.normalize("NFC"));
}
__name(IsIdnEmail, "IsIdnEmail");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/idn_hostname.js
function IsIdnHostname2(value) {
  return IsIdnHostname(value);
}
__name(IsIdnHostname2, "IsIdnHostname");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/ipv4.js
var IPv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
function IsIPv4(value) {
  return IPv4.test(value);
}
__name(IsIPv4, "IsIPv4");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/ipv6.js
var IPv6 = /^(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:)?[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)$/i;
function IsIPv6(value) {
  return IPv6.test(value);
}
__name(IsIPv6, "IsIPv6");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/iri.js
var IpvFutureMatchMaxLength = 2048;
var IpvFutureMatch = /\[[vV][0-9a-fA-F]+\.[^\]]+\]/;
var InvalidIriChars = /[\x00-\x20<>^`{|}\\]/;
var InvalidPercentEncoding = /%(?![0-9a-fA-F]{2})/;
function NarrowIpvFuture(value) {
  return value.length < IpvFutureMatchMaxLength ? value.replace(IpvFutureMatch, "[::1]") : value;
}
__name(NarrowIpvFuture, "NarrowIpvFuture");
function IsIri(value) {
  if (InvalidIriChars.test(value))
    return false;
  if (InvalidPercentEncoding.test(value))
    return false;
  return URL.canParse(NarrowIpvFuture(value));
}
__name(IsIri, "IsIri");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/iri_reference.js
var InvalidIriChars2 = /[\x00-\x20\x7F\\]|%(?![0-9a-fA-F]{2})/;
var MalformedScheme = /^[a-zA-Z][a-zA-Z0-9+\-.]*\/\//;
function IsIriReference(value) {
  return !InvalidIriChars2.test(value) && !MalformedScheme.test(value) && URL.canParse(value, "http://example.com");
}
__name(IsIriReference, "IsIriReference");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/json_pointer.js
var JsonPointer = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
function IsJsonPointer(value) {
  return JsonPointer.test(value);
}
__name(IsJsonPointer, "IsJsonPointer");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/json_pointer_uri_fragment.js
var JsonPointerUriFragment = /^#(?:\/(?:[a-z0-9_\-.!$&'()*+,;:=@]|%[0-9a-f]{2}|~0|~1)*)*$/i;
function IsJsonPointerUriFragment(value) {
  return JsonPointerUriFragment.test(value);
}
__name(IsJsonPointerUriFragment, "IsJsonPointerUriFragment");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/regex.js
function IsRegex(value) {
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
}
__name(IsRegex, "IsRegex");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/relative_json_pointer.js
var RelativeJsonPointer = /^(?:0|[1-9][0-9]*)(?:#|(?:\/(?:[^~/]|~0|~1)*)*)$/;
function IsRelativeJsonPointer(value) {
  return RelativeJsonPointer.test(value);
}
__name(IsRelativeJsonPointer, "IsRelativeJsonPointer");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/uri.js
var Uri = /^[a-z][a-z0-9+\-.]*:(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?(?:\?(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
function IsUri(value) {
  return Uri.test(value);
}
__name(IsUri, "IsUri");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/uri_reference.js
var UriReference = /^(?:[a-z][a-z0-9+\-.]*:(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?)(?:\?(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
function IsUriReference(value) {
  return UriReference.test(value);
}
__name(IsUriReference, "IsUriReference");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/uri_template.js
var UriTemplate = /^(?:(?:[^\x00-\x20"<>%\\^`{|}\x7f]|%[0-9a-f]{2})|\{[+#./;?&=,!@|]?(?:[a-z0-9_]|%[0-9a-f]{2})+(?:\.(?:[a-z0-9_]|%[0-9a-f]{2})+)*(?::[1-9]\d{0,3}|\*)?(?:,(?:[a-z0-9_]|%[0-9a-f]{2})+(?:\.(?:[a-z0-9_]|%[0-9a-f]{2})+)*(?::[1-9]\d{0,3}|\*)?)*\})*$/i;
function IsUriTemplate(value) {
  return UriTemplate.test(value);
}
__name(IsUriTemplate, "IsUriTemplate");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/url.js
function IsUrl(value) {
  return URL.canParse(value);
}
__name(IsUrl, "IsUrl");

// node_modules/@earendil-works/pi-schema/dist/formats/typebox/uuid.js
var Uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function IsUuid(value) {
  return Uuid.test(value);
}
__name(IsUuid, "IsUuid");

// node_modules/@earendil-works/pi-schema/dist/formats/index.js
var formats = Object.freeze({
  date: IsDate,
  "date-time": IsDateTime,
  duration: IsDuration,
  email: IsEmail,
  hostname: IsHostname2,
  "idn-email": IsIdnEmail,
  "idn-hostname": IsIdnHostname2,
  ipv4: IsIPv4,
  ipv6: IsIPv6,
  iri: IsIri,
  "iri-reference": IsIriReference,
  "json-pointer": IsJsonPointer,
  "json-pointer-uri-fragment": IsJsonPointerUriFragment,
  regex: IsRegex,
  "relative-json-pointer": IsRelativeJsonPointer,
  time: IsTime,
  uri: IsUri,
  "uri-reference": IsUriReference,
  "uri-template": IsUriTemplate,
  url: IsUrl,
  uuid: IsUuid
});

// node_modules/@earendil-works/pi-ai/dist/utils/validation.js
var validatorCache = /* @__PURE__ */ new WeakMap();
function getValidator(schema) {
  const cached = validatorCache.get(schema);
  if (cached) {
    return cached;
  }
  const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
  validatorCache.set(schema, validator);
  return validator;
}
__name(getValidator, "getValidator");
function formatValidationPath(pointer2) {
  if (pointer2 === "")
    return "root";
  return pointer2.slice(1).split("/").map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~")).join(".");
}
__name(formatValidationPath, "formatValidationPath");
function validateToolArguments(tool, toolCall) {
  if (toolCall.argumentsError) {
    throw new Error(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
  }
  const result = getValidator(tool.parameters).parse(structuredClone(toolCall.arguments));
  if (result.ok) {
    return result.value;
  }
  const errors = result.errors.map((error) => `  - ${formatValidationPath(error.path)}: ${error.message}`).join("\n");
  const errorMessage = `Validation failed for tool "${toolCall.name}":
${errors}

Received arguments:
${JSON.stringify(toolCall.arguments, null, 2)}`;
  throw new Error(errorMessage);
}
__name(validateToolArguments, "validateToolArguments");

// src/pi/tools.ts
function safeJson(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
__name(safeJson, "safeJson");
function summarize(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 240)}\u2026` : text;
}
__name(summarize, "summarize");
function mapMcpTools(client) {
  return client.tools.map((tool) => {
    const name = tool.name;
    return {
      name,
      label: name,
      description: tool.description || "",
      parameters: isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object" },
      async execute(_toolCallId, params) {
        const output = await client.call(name, isRecord(params) ? params : {});
        return {
          content: [{ type: "text", text: output }],
          details: {}
        };
      }
    };
  });
}
__name(mapMcpTools, "mapMcpTools");
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord, "isRecord");

// src/runtime/subrequest-budget.ts
var DEFAULT_SUBREQUEST_BUDGET = 50;
var ESSENTIAL_HEADROOM = 12;
var REDIRECT_HEADROOM = 2;
var REPORT_ATTEMPTS_PER_RUN = 2;
var TERMINAL_EVENT_RESERVE_PER_RUN = 1;
var TERMINAL_RESERVE_PER_RUN = REPORT_ATTEMPTS_PER_RUN + TERMINAL_EVENT_RESERVE_PER_RUN;
var EVENT_FLUSH_EVENTS = 32;
var EVENT_FLUSH_BYTES = 4096;
var EVENT_FLUSH_INTERVAL_MS = 300;
var SubrequestBudgetExhaustedError = class extends Error {
  static {
    __name(this, "SubrequestBudgetExhaustedError");
  }
};
function isSubrequestLimitError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /too many subrequests/i.test(message);
}
__name(isSubrequestLimitError, "isSubrequestLimitError");
var RunTerminalReservation = class {
  constructor(budget, runId) {
    this.budget = budget;
    this.runId = runId;
  }
  budget;
  runId;
  static {
    __name(this, "RunTerminalReservation");
  }
  reportAttempts = REPORT_ATTEMPTS_PER_RUN;
  terminalEvents = TERMINAL_EVENT_RESERVE_PER_RUN;
  released = false;
  /** Slots still held for this run. */
  get held() {
    return this.released ? 0 : this.reportAttempts + this.terminalEvents;
  }
  get reportAttemptsLeft() {
    return this.released ? 0 : this.reportAttempts;
  }
  get terminalEventsLeft() {
    return this.released ? 0 : this.terminalEvents;
  }
  /** One terminal report (PATCH) attempt from this run's own headroom. */
  takeReport() {
    if (this.released || this.reportAttempts <= 0 || !this.budget.chargeReserved()) return false;
    this.reportAttempts--;
    return true;
  }
  /** The optional final/error UI batch; never the report's headroom. */
  takeTerminalEvents() {
    if (this.released || this.terminalEvents <= 0 || !this.budget.chargeReserved()) return false;
    this.terminalEvents--;
    return true;
  }
  /** Returns unused slots; safe to call more than once (`finally` + error paths). */
  release() {
    if (this.released) return;
    this.released = true;
    this.reportAttempts = 0;
    this.terminalEvents = 0;
    this.budget.forgetRun(this.runId);
  }
};
var SubrequestBudget = class {
  static {
    __name(this, "SubrequestBudget");
  }
  /** The platform limit this budget mirrors. */
  limit;
  /** What the runtime is willing to spend: the limit minus redirect headroom. */
  usable;
  used = 0;
  redirects = 0;
  capHit = false;
  reservations = /* @__PURE__ */ new Map();
  constructor(limit = DEFAULT_SUBREQUEST_BUDGET) {
    const parsed = Math.floor(Number(limit));
    this.limit = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SUBREQUEST_BUDGET;
    this.usable = Math.max(1, this.limit - REDIRECT_HEADROOM);
  }
  /** Fetches charged to this invocation. */
  get spent() {
    return this.used;
  }
  /** True once the platform itself rejected a fetch for this reason. */
  get exhausted() {
    return this.capHit;
  }
  /** Redirect hops the platform already counted (each is one more subrequest). */
  get redirectsSeen() {
    return this.redirects;
  }
  /** Terminal slots held by runs that are still in flight. */
  get reserved() {
    let total = 0;
    for (const reservation of this.reservations.values()) total += reservation.held;
    return total;
  }
  remaining() {
    return Math.max(0, this.usable - this.used - this.redirects);
  }
  allows(tier) {
    if (this.capHit) return false;
    return tier === "essential" ? this.remaining() > this.reserved : this.remaining() > this.reserved + ESSENTIAL_HEADROOM;
  }
  /** Reserves one subrequest when the tier still has headroom. */
  take(tier) {
    if (!this.allows(tier)) return false;
    this.used++;
    return true;
  }
  /**
   * Reserves the terminal headroom of one claimed run. Returns null when this
   * invocation cannot pay for the run's report (or already reserved it), so the
   * caller leaves the turn queued instead of claiming work it cannot finish.
   */
  reserveRun(runId) {
    if (this.capHit) return null;
    if (this.reservations.has(runId)) return null;
    if (this.remaining() - this.reserved <= TERMINAL_RESERVE_PER_RUN) return null;
    const reservation = new RunTerminalReservation(this, runId);
    this.reservations.set(runId, reservation);
    return reservation;
  }
  /** Internal to RunTerminalReservation: charge one already-reserved slot. */
  chargeReserved() {
    if (this.capHit) return false;
    this.used++;
    return true;
  }
  /** Internal to RunTerminalReservation.release(). */
  forgetRun(runId) {
    this.reservations.delete(runId);
  }
  /**
   * The platform said this invocation is out of subrequests. No further fetch
   * can succeed, so stop spending (and stop retrying) until the next one.
   */
  markCapHit() {
    this.capHit = true;
  }
  /** A response followed at least one redirect the platform already counted. */
  noteRedirect() {
    this.redirects++;
  }
  /**
   * Best-effort subrequests one turn may spend. Dividing by the concurrent turn
   * slots keeps two chat turns and one background turn from consuming each
   * other's streaming budget while still leaving every run's terminal
   * reservation and the essential headroom.
   */
  bestEffortAllowance(slots) {
    const divisor = Math.max(1, Math.floor(slots));
    const shareable = this.usable - TERMINAL_RESERVE_PER_RUN * divisor - ESSENTIAL_HEADROOM;
    return Math.max(4, Math.floor(shareable / divisor));
  }
};
function createSubrequestBudget(configured) {
  if (configured === void 0 || configured === null || configured === "") {
    return new SubrequestBudget(DEFAULT_SUBREQUEST_BUDGET);
  }
  const parsed = Math.floor(Number(configured));
  return new SubrequestBudget(Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SUBREQUEST_BUDGET);
}
__name(createSubrequestBudget, "createSubrequestBudget");
async function fetchWithBudget(budget, input, init, charge) {
  const label = typeof charge === "string" ? charge : "terminal";
  const allowed = typeof charge === "string" ? budget.take(charge) : charge();
  if (!allowed) {
    throw new SubrequestBudgetExhaustedError(`subrequest budget spent (${label})`);
  }
  let response;
  try {
    response = await fetch(input, init);
  } catch (error) {
    if (isSubrequestLimitError(error)) budget.markCapHit();
    throw error;
  }
  if (response.redirected) budget.noteRedirect();
  return response;
}
__name(fetchWithBudget, "fetchWithBudget");
function shouldFlushEventBatch(state) {
  if (state.spent >= state.allowance) return false;
  if (!state.firstFlushed && state.events > 0) return true;
  return state.events >= EVENT_FLUSH_EVENTS || state.bytes >= EVENT_FLUSH_BYTES || state.sinceFlushMs >= EVENT_FLUSH_INTERVAL_MS;
}
__name(shouldFlushEventBatch, "shouldFlushEventBatch");

// src/runtime/endpoints.ts
function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}
__name(trimSlash, "trimSlash");
function resolveBackendUrl(env) {
  const isDev = String(env.ENVIRONMENT || "").trim().toLowerCase() === "development";
  const devUrl = String(env.URL_BACKEND_DEV || "").trim();
  if (isDev && devUrl) return trimSlash(devUrl);
  return trimSlash(String(env.URL_BACKEND || "").trim());
}
__name(resolveBackendUrl, "resolveBackendUrl");
function isPlaceholderToken(value) {
  const token = String(value || "").trim();
  if (!token) return true;
  return /^replace_with/i.test(token) || /\breplace_me\b/i.test(token);
}
__name(isPlaceholderToken, "isPlaceholderToken");
function runtimePath(apiUrl2, path) {
  return `${trimSlash(apiUrl2)}/api/v1/agent-runtime/worker${path}`;
}
__name(runtimePath, "runtimePath");
async function runtimeFetch(apiUrl2, workerToken2, path, init = {}) {
  const response = await fetch(runtimePath(apiUrl2, path), {
    ...init,
    headers: {
      Authorization: `Bearer ${workerToken2}`,
      "Content-Type": "application/json",
      ...init.headers || {}
    }
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { ok: response.ok, status: response.status, body };
}
__name(runtimeFetch, "runtimeFetch");
async function withRequestTimeout(operation, ms, message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(message)), ms);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
__name(withRequestTimeout, "withRequestTimeout");

// src/pi/stream-fn.ts
var ApiError = class extends Error {
  constructor(status, message, errorCode = "") {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
  status;
  errorCode;
  static {
    __name(this, "ApiError");
  }
};
async function* sseDataLines(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    if (signal?.aborted) {
      await reader.cancel(signal.reason).catch(() => {
      });
      throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
    }
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
}
__name(sseDataLines, "sseDataLines");
var ANTHROPIC_PROTOCOL_PROVIDERS = /* @__PURE__ */ new Set(["anthropic", "claude-compatible", "claude"]);
function resolveModelApiKey(env) {
  const preferred = String(env.PROVIDER_MODEL_API_KEY || "").trim();
  if (preferred && !isPlaceholderToken(preferred)) return preferred;
  const provider = deployedProvider(env);
  if (pinnedProviders.has(provider) || provider && preferred) return "";
  const legacy = String(env.MODEL_API_KEY || "").trim();
  return isPlaceholderToken(legacy) ? "" : legacy;
}
__name(resolveModelApiKey, "resolveModelApiKey");
var pinnedProviders = /* @__PURE__ */ new Map([
  ["netra", "https://api.netraruntime.com/v1"],
  ["sumopod", "https://ai.sumopod.com/v1"],
  ["commandcode", "https://api.commandcode.ai/provider/v1"],
  ["opencode", "https://opencode.ai/zen/v1"]
]);
var pinnedHosts = new Set(Array.from(pinnedProviders.values(), (base) => new URL(base).hostname));
var providerBases = new Map([
  ...pinnedProviders,
  ["openrouter", "https://openrouter.ai/api/v1"],
  ["openai-compatible", "https://api.openai.com/v1"],
  ["claude-compatible", "https://api.anthropic.com"]
]);
function deployedProvider(env) {
  const id = String(env.MODEL_PROVIDER || "").trim().toLowerCase();
  return providerBases.has(id) ? id : "";
}
__name(deployedProvider, "deployedProvider");
function invalidProvider() {
  throw new ApiError(400, "Check the deployed model provider and the agent provider in Firmngin.", "MODEL_PROVIDER_INVALID");
}
__name(invalidProvider, "invalidProvider");
function compatibleBase(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return invalidProvider();
  }
  if (url.protocol !== "https:" || url.username || url.password || raw.includes("?") || raw.includes("#")) {
    invalidProvider();
  }
  return trimSlash2(url.href);
}
__name(compatibleBase, "compatibleBase");
function modelConnection(env, claim) {
  const provider = String(claim.provider || "").trim().toLowerCase();
  const pin = deployedProvider(env);
  const custom = String(env.MODEL_BASE_URL || "").trim();
  let protocol;
  let baseUrl;
  if (String(env.MODEL_PROVIDER || "").trim()) {
    if (!pin || provider !== pin) invalidProvider();
    protocol = pin === "claude-compatible" ? "anthropic" : "openai";
    baseUrl = custom && (pin === "openai-compatible" || pin === "claude-compatible") ? compatibleBase(custom) : providerBases.get(pin);
  } else {
    if (pinnedProviders.has(provider)) invalidProvider();
    const wire = String(claim.model_protocol || "").trim().toLowerCase();
    const legacy = trimSlash2(claim.model_base_url || custom);
    if (legacy && legacy !== trimSlash2(custom)) {
      let host;
      try {
        host = new URL(legacy).hostname.toLowerCase().replace(/\.$/, "");
      } catch {
        return invalidProvider();
      }
      if (pinnedHosts.has(host)) invalidProvider();
    }
    protocol = wire === "anthropic" || wire === "openai" ? wire : ANTHROPIC_PROTOCOL_PROVIDERS.has(provider) || legacy.includes("anthropic") ? "anthropic" : "openai";
    baseUrl = legacy || (protocol === "anthropic" ? "https://api.anthropic.com" : "https://openrouter.ai/api/v1");
  }
  const parsed = Number(env.MODEL_MAX_TOKENS);
  const maxTokens = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8192;
  return { baseUrl, protocol, apiKey: resolveModelApiKey(env), maxTokens };
}
__name(modelConnection, "modelConnection");
function trimSlash2(value) {
  return String(value || "").replace(/\/+$/, "");
}
__name(trimSlash2, "trimSlash");
async function callModel(budget, model, messages2, tools, onDelta, connection, signal, runId, onReasoning) {
  if (connection.protocol === "anthropic") {
    return callAnthropicModel(budget, model, messages2, tools, onDelta, connection, signal, runId, onReasoning);
  }
  return callOpenAIModel(budget, model, messages2, tools, onDelta, connection, signal, runId, onReasoning);
}
__name(callModel, "callModel");
async function callOpenAIModel(budget, model, messages2, tools, onDelta, connection, signal, runId, onReasoning) {
  const base = connection.baseUrl;
  const body = { model, messages: messages2, stream: true };
  if (tools.length) {
    body.tools = tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description || "", parameters: tool.inputSchema || { type: "object" } }
    }));
  }
  const requestStartedAt = Date.now();
  const response = await fetchWithBudget(budget, `${base}/chat/completions`, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${connection.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    signal
  }, "essential");
  if (!response.ok) {
    await response.body?.cancel().catch(() => {
    });
    const message = `Model provider returned ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, message, "MODEL_AUTH_FAILED");
    }
    throw new ApiError(response.status, message, "MODEL_REQUEST_FAILED");
  }
  let content = "";
  const calls = /* @__PURE__ */ new Map();
  let firstDeltaAt = 0;
  for await (const data of sseDataLines(response, signal)) {
    if (!data || data === "[DONE]") continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.content === "string" && delta.content.length) {
      if (!firstDeltaAt) {
        firstDeltaAt = Date.now();
        console.log({
          event: "run.stage",
          run_id: runId,
          stage: "provider_first_delta",
          duration_ms: firstDeltaAt - requestStartedAt
        });
      }
      content += delta.content;
      await onDelta(delta.content);
    }
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (onReasoning && typeof reasoning === "string" && reasoning.length) {
      await onReasoning(reasoning);
    }
    for (const call of delta.tool_calls || []) {
      const index = Number(call.index ?? 0);
      const current = calls.get(index) || { id: "", name: "", arguments: "" };
      if (call.id) current.id = call.id;
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments) current.arguments += call.function.arguments;
      calls.set(index, current);
    }
  }
  return {
    content,
    toolCalls: [...calls.values()].filter((call) => call.name)
  };
}
__name(callOpenAIModel, "callOpenAIModel");
function anthropicEndpoint(base) {
  return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}
__name(anthropicEndpoint, "anthropicEndpoint");
function toAnthropicMessages(messages2) {
  const systemParts = [];
  const out = [];
  for (const message of messages2) {
    if (message.role === "system") {
      if (message.content) systemParts.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: message.tool_call_id || "",
        content: message.content || ""
      };
      const previous = out[out.length - 1];
      if (previous && previous.role === "user" && Array.isArray(previous.content)) {
        previous.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      const blocks = [];
      if (message.content) blocks.push({ type: "text", text: message.content });
      for (const call of message.tool_calls) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input: safeJson(call.function.arguments)
        });
      }
      out.push({ role: "assistant", content: blocks });
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    if (message.content) out.push({ role, content: message.content });
  }
  return { system: systemParts.join("\n\n"), messages: out };
}
__name(toAnthropicMessages, "toAnthropicMessages");
async function callAnthropicModel(budget, model, messages2, tools, onDelta, connection, signal, runId, onReasoning) {
  const { system, messages: anthropicMessages } = toAnthropicMessages(messages2);
  const body = {
    model,
    max_tokens: connection.maxTokens,
    stream: true,
    messages: anthropicMessages
  };
  if (system) body.system = system;
  if (tools.length) {
    body.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description || "",
      input_schema: tool.inputSchema || { type: "object" }
    }));
  }
  const requestStartedAt = Date.now();
  const response = await fetchWithBudget(budget, anthropicEndpoint(connection.baseUrl), {
    method: "POST",
    redirect: "manual",
    headers: {
      "x-api-key": connection.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    signal
  }, "essential");
  if (!response.ok) {
    await response.body?.cancel().catch(() => {
    });
    const message = `Model provider returned ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, message, "MODEL_AUTH_FAILED");
    }
    throw new ApiError(response.status, message, "MODEL_REQUEST_FAILED");
  }
  let content = "";
  const calls = /* @__PURE__ */ new Map();
  let activeToolIndex = -1;
  let firstDeltaAt = 0;
  for await (const data of sseDataLines(response, signal)) {
    if (!data) continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk?.type === "content_block_start") {
      const block = chunk?.content_block;
      if (block?.type === "tool_use") {
        activeToolIndex = Number(chunk.index ?? 0);
        calls.set(activeToolIndex, {
          id: block.id || `tool_${activeToolIndex}`,
          name: block.name || "",
          arguments: ""
        });
      }
      continue;
    }
    if (chunk?.type === "content_block_delta") {
      const delta = chunk?.delta;
      if (delta?.type === "text_delta" && delta.text) {
        if (!firstDeltaAt) {
          firstDeltaAt = Date.now();
          console.log({
            event: "run.stage",
            run_id: runId,
            stage: "provider_first_delta",
            duration_ms: firstDeltaAt - requestStartedAt
          });
        }
        content += delta.text;
        await onDelta(delta.text);
      } else if (delta?.type === "thinking_delta" && delta.thinking) {
        if (onReasoning) await onReasoning(delta.thinking);
      } else if (delta?.type === "input_json_delta" && delta.partial_json) {
        const current = calls.get(activeToolIndex);
        if (current) current.arguments += delta.partial_json;
      }
      continue;
    }
    if (chunk?.type === "content_block_stop") {
      activeToolIndex = -1;
      continue;
    }
    if (chunk?.type === "message_stop") break;
  }
  return {
    content,
    toolCalls: [...calls.values()].filter((call) => call.name)
  };
}
__name(callAnthropicModel, "callAnthropicModel");
var EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};
function createStreamFn(config) {
  return (model, context) => {
    const stream = createAssistantMessageEventStream();
    void streamModelResponse(model, context, config, stream);
    return stream;
  };
}
__name(createStreamFn, "createStreamFn");
async function streamModelResponse(model, context, config, stream) {
  const partial = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: "pending",
    timestamp: Date.now()
  };
  try {
    const tools = getCurrentTools(context.messages).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: isRecord2(tool.parameters) ? tool.parameters : { type: "object" }
    }));
    const messages2 = toChatMessages(context.messages);
    stream.push({ type: "start", partial });
    let textIndex = -1;
    let thinkingIndex = -1;
    const result = await callModel(config.budget, model.id, messages2, tools, async (text) => {
      if (textIndex < 0) {
        partial.content.push({ type: "text", text: "" });
        textIndex = partial.content.length - 1;
        stream.push({ type: "text_start", contentIndex: textIndex, partial });
      }
      const block = partial.content[textIndex];
      block.text += text;
      stream.push({ type: "text_delta", contentIndex: textIndex, delta: text, partial });
    }, config.connection, config.signal, config.runId, async (text) => {
      if (thinkingIndex < 0) {
        partial.content.push({ type: "thinking", thinking: "" });
        thinkingIndex = partial.content.length - 1;
        stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial });
      }
      const block = partial.content[thinkingIndex];
      block.thinking += text;
      stream.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta: text, partial });
    });
    if (thinkingIndex >= 0) {
      stream.push({
        type: "thinking_end",
        contentIndex: thinkingIndex,
        content: partial.content[thinkingIndex].thinking,
        partial
      });
    }
    if (textIndex >= 0) {
      stream.push({ type: "text_end", contentIndex: textIndex, content: partial.content[textIndex].text, partial });
    }
    result.toolCalls.forEach((call, index) => {
      const id = call.id || `call_${index}_${call.name}`;
      let args = {};
      let argsError;
      try {
        const parsed = JSON.parse(call.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed;
        } else {
          argsError = "The model's arguments were not a JSON object";
        }
      } catch (error) {
        argsError = error instanceof Error ? error.message : "The model's arguments were not valid JSON";
      }
      const block = {
        type: "toolCall",
        id,
        name: call.name,
        arguments: args,
        ...argsError ? { argumentsError: argsError } : {}
      };
      stream.push({ type: "toolcall_start", contentIndex: partial.content.length, partial });
      partial.content.push(block);
      stream.push({ type: "toolcall_end", contentIndex: partial.content.length - 1, toolCall: block, partial });
    });
    const stopReason = result.toolCalls.length ? "toolUse" : "stop";
    partial.stopReason = stopReason;
    stream.push({ type: "done", reason: stopReason === "toolUse" ? "toolUse" : "stop", message: partial });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    partial.stopReason = "error";
    partial.errorMessage = errorMessage;
    if (error instanceof ApiError) {
      partial.diagnostics = [{
        type: "model_request_failed",
        timestamp: Date.now(),
        error: { name: "ApiError", message: errorMessage },
        details: { status: error.status, errorCode: error.errorCode }
      }];
    }
    stream.push({ type: "error", reason: "error", error: partial });
  }
}
__name(streamModelResponse, "streamModelResponse");
function toChatMessages(messages2) {
  const out = [];
  for (const message of messages2) {
    if (message.role === "system") {
      out.push({ role: "system", content: contentText(message.content) });
    } else if (message.role === "user") {
      out.push({ role: "user", content: contentText(message.content) });
    } else if (message.role === "assistant") {
      const text = contentText(message.content);
      const toolCalls = message.content.filter((block) => block.type === "toolCall");
      if (toolCalls.length) {
        out.push({
          role: "assistant",
          content: text,
          tool_calls: toolCalls.map((block) => ({
            id: block.id,
            type: "function",
            function: { name: block.name, arguments: JSON.stringify(block.arguments) }
          }))
        });
      } else if (text) {
        out.push({ role: "assistant", content: text });
      }
    } else if (message.role === "toolResult") {
      out.push({ role: "tool", tool_call_id: message.toolCallId, content: contentText(message.content) });
    }
  }
  return out;
}
__name(toChatMessages, "toChatMessages");
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord2, "isRecord");

// src/runtime/bounded-body.ts
var RequestBodyTooLargeError = class extends Error {
  static {
    __name(this, "RequestBodyTooLargeError");
  }
};
async function readBoundedRequestBody(request, maxBytes) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("request body exceeds limit").catch(() => {
        });
        throw new RequestBodyTooLargeError("request body exceeds limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
__name(readBoundedRequestBody, "readBoundedRequestBody");

// src/runtime/wake-auth.ts
var encoder = new TextEncoder();
var WAKE_REPLAY_WINDOW_SECONDS = 300;
var WAKE_SIGNING_KEY_DOMAIN = "firmngin/data-agent/wake-signing-key/v1";
async function deriveWakeSigningKey(workerToken2) {
  const token = String(workerToken2 || "").trim();
  if (!token) return "";
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(WAKE_SIGNING_KEY_DOMAIN));
  return hex(new Uint8Array(mac));
}
__name(deriveWakeSigningKey, "deriveWakeSigningKey");
function wakeCanonical(method, path, timestamp, nonce, bodyHash, deploymentId, workspaceId) {
  return [method, path, timestamp, nonce, bodyHash, deploymentId, workspaceId].join("\n");
}
__name(wakeCanonical, "wakeCanonical");
async function verifyWakeSignature(request, body, secret, nowSeconds = Math.floor(Date.now() / 1e3)) {
  const timestampRaw = request.headers.get("X-Firmngin-Timestamp") || "";
  const nonce = request.headers.get("X-Firmngin-Nonce") || "";
  const deploymentId = request.headers.get("X-Firmngin-Deployment-ID") || "";
  const workspaceId = request.headers.get("X-Firmngin-Workspace-ID") || "";
  const bodyHashHeader = (request.headers.get("X-Firmngin-Body-SHA256") || "").toLowerCase();
  const signatureHeader = request.headers.get("X-Firmngin-Signature") || "";
  const timestamp = Number(timestampRaw);
  if (!Number.isInteger(timestamp) || Math.abs(nowSeconds - timestamp) > WAKE_REPLAY_WINDOW_SECONDS) {
    throw new WakeAuthError(401, "wake timestamp is outside the replay window");
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    throw new WakeAuthError(401, "wake nonce is invalid");
  }
  if (!isUuid(deploymentId) || !isUuid(workspaceId)) {
    throw new WakeAuthError(401, "wake deployment binding is invalid");
  }
  if (!/^v1=[0-9a-f]{64}$/i.test(signatureHeader) || !/^[0-9a-f]{64}$/i.test(bodyHashHeader)) {
    throw new WakeAuthError(401, "wake signature is invalid");
  }
  const digest = await crypto.subtle.digest("SHA-256", body);
  const bodyHash = hex(new Uint8Array(digest));
  if (bodyHash !== bodyHashHeader) {
    throw new WakeAuthError(401, "wake body hash mismatch");
  }
  const canonical = wakeCanonical(
    request.method.toUpperCase(),
    new URL(request.url).pathname,
    timestampRaw,
    nonce,
    bodyHash,
    deploymentId,
    workspaceId
  );
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    unhex(signatureHeader.slice(3)),
    encoder.encode(canonical)
  );
  if (!valid) throw new WakeAuthError(401, "wake signature is invalid");
  return { deploymentId, workspaceId, nonce, timestamp };
}
__name(verifyWakeSignature, "verifyWakeSignature");
var WakeAuthError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
  status;
  static {
    __name(this, "WakeAuthError");
  }
};
function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
__name(isUuid, "isUuid");
function hex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
function unhex(value) {
  const result = new Uint8Array(value.length / 2);
  for (let i = 0; i < value.length; i += 2) result[i / 2] = Number.parseInt(value.slice(i, i + 2), 16);
  return result;
}
__name(unhex, "unhex");

// src/runtime/chat-storage.ts
var MAX_BYTES = 16 * 1024 * 1024;
var MAX_ITEMS = 200;
var encoder2 = new TextEncoder();
function fail(status, error) {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store" } });
}
__name(fail, "fail");
function respond(items = []) {
  const body = JSON.stringify({ items });
  if (encoder2.encode(body).length > MAX_BYTES) return fail(413, "BODY_TOO_LARGE");
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
__name(respond, "respond");
function validRequest(input) {
  if (!input || !["put", "get", "delete"].includes(input.op) || ![input.workspace_id, input.agent_id, input.conversation_id].every((id) => typeof id === "string" && isUuid(id)) || !Array.isArray(input.items) || input.items.length > MAX_ITEMS || !input.items.length && input.op !== "delete") return false;
  const seen = /* @__PURE__ */ new Set();
  for (const item of input.items) {
    if (typeof item?.key !== "string" || !/^(msg|file):/.test(item.key) || !isUuid(item.key.slice(item.key.indexOf(":") + 1)) || seen.has(item.key) || item.key.startsWith("file:") && input.items.length !== 1 || input.op === "put" && typeof item.value !== "string") return false;
    seen.add(item.key);
  }
  return true;
}
__name(validRequest, "validRequest");
async function claimNonce(db, binding) {
  const result = await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS chat_messages (
      workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      message_key TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, agent_id, conversation_id, message_key, part)
    ) WITHOUT ROWID`),
    db.prepare("CREATE TABLE IF NOT EXISTS chat_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS chat_nonce_expiry ON chat_nonces(expires_at)"),
    db.prepare("DELETE FROM chat_nonces WHERE expires_at < ?").bind(Math.floor(Date.now() / 1e3)),
    db.prepare("INSERT OR IGNORE INTO chat_nonces (nonce, expires_at) VALUES (?, ?)").bind(binding.deploymentId + ":" + binding.nonce, binding.timestamp + WAKE_REPLAY_WINDOW_SECONDS)
  ]);
  return result[result.length - 1].meta.changes === 1;
}
__name(claimNonce, "claimNonce");
var conversation = "workspace_id = ?1 AND agent_id = ?2 AND conversation_id = ?3";
var selected = conversation + " AND message_key IN (SELECT value FROM json_each(?4))";
async function messages(db, input, scope) {
  const keys = JSON.stringify(input.items.map((item) => item.key));
  if (input.op === "get") {
    const { results } = await db.prepare(`
      WITH size AS (SELECT SUM(bytes) AS total FROM chat_messages WHERE ${selected})
      SELECT message_key, value, part FROM chat_messages WHERE ${selected}
        AND (SELECT total FROM size) <= ?5
      UNION ALL SELECT NULL, NULL, NULL FROM size WHERE total > ?5
      ORDER BY message_key, part
    `).bind(...scope, keys, MAX_BYTES).all();
    const values = /* @__PURE__ */ new Map();
    for (const row of results) {
      if (row.message_key === null) return fail(413, "BODY_TOO_LARGE");
      values.set(row.message_key, (values.get(row.message_key) ?? "") + row.value);
    }
    if (values.size !== input.items.length) return fail(404, "CHAT_ITEM_NOT_FOUND");
    return respond(input.items.map(({ key }) => ({ key, value: values.get(key) })));
  }
  const statements = [db.prepare("DELETE FROM chat_messages WHERE " + selected).bind(...scope, keys)];
  if (input.op === "put") {
    for (const item of input.items) {
      const value = item.value;
      let start = 0;
      let part = 0;
      do {
        let end = Math.min(start + 5e5, value.length);
        if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
        const chunk = value.slice(start, end);
        statements.push(db.prepare(`INSERT INTO chat_messages
          (workspace_id, agent_id, conversation_id, message_key, part, value, bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(...scope, item.key, part++, chunk, encoder2.encode(chunk).length));
        start = end;
      } while (start < value.length);
    }
  }
  await db.batch(statements);
  return respond();
}
__name(messages, "messages");
async function fileOperation(bucket, op, prefix, item) {
  const path = prefix + item.key;
  if (op === "delete") {
    await bucket.delete(path);
    return respond();
  }
  if (op === "put") {
    let binary;
    try {
      binary = atob(item.value);
    } catch {
      return fail(400, "INVALID_CHAT_FILE");
    }
    const bytes2 = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes2[i] = binary.charCodeAt(i);
    await bucket.put(path, bytes2);
    return respond();
  }
  const file = await bucket.get(path);
  if (!file) return fail(404, "CHAT_ITEM_NOT_FOUND");
  if (file.size > MAX_BYTES * 3 / 4) {
    await file.body.cancel();
    return fail(413, "BODY_TOO_LARGE");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const encoded = [];
  for (let i = 0; i < bytes.length; i += 12288) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 12288))));
  }
  return respond([{ key: item.key, value: encoded.join("") }]);
}
__name(fileOperation, "fileOperation");
async function handleChatStorage(request, secret, db, bucket) {
  if (Number(request.headers.get("Content-Length")) > MAX_BYTES) return fail(413, "BODY_TOO_LARGE");
  let raw;
  try {
    raw = await readBoundedRequestBody(request, MAX_BYTES);
  } catch (error) {
    return error instanceof RequestBodyTooLargeError ? fail(413, "BODY_TOO_LARGE") : fail(400, "INVALID_CHAT_BODY");
  }
  let binding;
  try {
    binding = await verifyWakeSignature(request, raw, secret);
  } catch {
    return fail(401, "INVALID_WAKE_SIGNATURE");
  }
  let input;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return fail(400, "INVALID_CHAT_BODY");
  }
  if (!validRequest(input)) return fail(400, "INVALID_CHAT_BODY");
  if (input.workspace_id !== binding.workspaceId) return fail(403, "WORKSPACE_MISMATCH");
  const scope = [input.workspace_id, input.agent_id, input.conversation_id];
  const prefix = "chat/" + scope.join("/") + "/";
  try {
    if (!await claimNonce(db, binding)) return fail(409, "NONCE_REUSED");
    if (input.op === "delete" && !input.items.length) {
      for (; ; ) {
        const page = await bucket.list({ prefix, limit: 1e3 });
        if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
        if (!page.truncated) break;
      }
      await db.prepare("DELETE FROM chat_messages WHERE " + conversation).bind(...scope).run();
      return respond();
    }
    if (input.items[0].key.startsWith("file:")) {
      return await fileOperation(bucket, input.op, prefix, input.items[0]);
    }
    return await messages(db, input, scope);
  } catch {
    return fail(503, "CHAT_STORAGE_UNAVAILABLE");
  }
}
__name(handleChatStorage, "handleChatStorage");

// src/landing.ts
var landingHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Firmngin \xB7 Always-On Agent</title>
<style>
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; font-family: system-ui, sans-serif; }

.always-on-scene {
  --surface: #fff;
  --line: #a3a3a3;
  --trace: #e5e5e5;
  --grid: #c8c8c8;
  --ink: #262626;
  --muted: #737373;
  --edge: #f0f0f0;
  --side: #e5e5e5;
  --accent: #5f4cfe;
  --code: #737373;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
}
.firmngin-mark { filter: invert(1); }
@media (prefers-color-scheme: dark) {
  body { background: #101010; }
  .firmngin-mark { filter: none; }
  .always-on-scene {
    --surface: #181818;
    --line: #737373;
    --trace: #333;
    --grid: #525252;
    --ink: #f5f5f5;
    --muted: #a3a3a3;
    --edge: #242424;
    --side: #303030;
    --accent: #a89cff;
    --code: #b0b0b0;
  }
}
.scene-svg { display: block; width: 100%; height: auto; }
.grid-line { stroke: var(--grid); stroke-width: .85; }
.surface, .screw { fill: var(--surface); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.edge, .socket { fill: var(--edge); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.side-dark { fill: var(--side); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.detail, .vent { stroke: var(--line); stroke-width: 1; stroke-linecap: round; }
.vent { stroke-width: .7; }
.trace, .cover-inset { stroke: var(--trace); stroke-width: 1; }
.circuit { stroke: var(--line); stroke-width: .7; opacity: .7; }
.chip { fill: #3c3c3c; stroke: #737373; stroke-width: 1; }
.shadow { fill: #000; opacity: .045; }
.pillar-outline { stroke: var(--line); stroke-width: 4; stroke-linecap: round; }
.pillar-core { stroke: var(--edge); stroke-width: 2; stroke-linecap: round; }
.clock-hand { stroke: var(--ink); stroke-width: 1.2; stroke-linecap: round; stroke-linejoin: round; }
.ink-fill { fill: var(--ink); }
.activity { fill: #ef4444; }
.ai-title { fill: var(--ink); font-size: 36px; font-family: inherit; font-weight: 500; letter-spacing: -1.7px; }
.code-line { stroke: var(--code); stroke-width: 1.4; stroke-linecap: round; stroke-dasharray: 100; stroke-dashoffset: 100; animation: code-write 6s steps(14, end) infinite; }
.code-line--worker:first-child { stroke: #f48120; }
.code-line--accent { stroke: var(--accent); }

@keyframes code-write {
  0%, 8% { stroke-dashoffset: 100; }
  28%, 84% { stroke-dashoffset: 0; }
  100% { stroke-dashoffset: 100; }
}
@media (prefers-reduced-motion: reduce) {
  .code-line { animation: none; stroke-dashoffset: 0; }
}
</style>
</head>
<body>
  <figure class="always-on-scene" aria-label="A schedule in your Cloudflare account triggers an AI agent that continues its conversation, while Firmngin keeps the loop alive.">
    <svg class="scene-svg" viewBox="60 90 680 343" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <pattern id="grid" width="36" height="36" patternUnits="userSpaceOnUse">
          <path d="M36 0H0V36" class="grid-line" />
        </pattern>
        <radialGradient id="fade">
          <stop offset="12%" stop-color="white" />
          <stop offset="100%" stop-color="black" />
        </radialGradient>
        <mask id="mask"><rect width="800" height="480" fill="url(#fade)" /></mask>

        <g id="board">
          <g transform="translate(0 210)">
            <path d="M-100 14L0-44L100 14L0 72Z" class="shadow" />
            <path d="M-100 0L0-58L100 0V10L0 68L-100 10Z" class="edge" />
            <path d="M0 58L100 0V10L0 68Z" class="side-dark" />
            <path d="M-100 0L0-58L100 0L0 58Z" class="surface" />
            <path d="M-87 0L0-50L87 0L0 50Z" class="trace" />
            <path d="M-76 15L-52 29M-70 12L-46 26M-64 9L-40 23" class="vent" />
            <circle cx="23" cy="50" r="2" class="activity" />
          </g>

          <g transform="matrix(.866 .5 -.866 .5 0 147)">
            <rect x="6" y="6" width="108" height="108" rx="3" class="edge" />
            <rect width="108" height="108" rx="3" class="surface" />
            <path d="M12 12H96V96H12Z" class="trace" />
            <path d="M18 37H31M18 47H31M18 57H31M77 37H90M77 47H90M77 57H90M38 17V30M48 17V30M58 17V30M38 77V91M48 77V91M58 77V91" class="circuit" />
            <rect x="30" y="30" width="48" height="48" rx="3" class="socket" />
            <rect x="37" y="37" width="34" height="34" rx="2" class="chip" />
            <path d="M18 87H29M78 87H91" class="detail" />
            <circle cx="8" cy="8" r="2" class="screw" />
            <circle cx="100" cy="8" r="2" class="screw" />
            <circle cx="8" cy="100" r="2" class="screw" />
            <circle cx="100" cy="100" r="2" class="screw" />
          </g>

          <g transform="translate(0 120)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(79.672 166)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(-79.672 166)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(0 212)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>

          <g transform="matrix(.866 .5 -.866 .5 0 112)">
            <rect x="5" y="5" width="108" height="108" rx="3" class="edge" />
            <rect width="108" height="108" rx="3" class="surface" />
            <path d="M10 10H98V98H10Z" class="cover-inset" />
            <circle cx="8" cy="8" r="2" class="screw" />
            <circle cx="100" cy="8" r="2" class="screw" />
            <circle cx="8" cy="100" r="2" class="screw" />
            <circle cx="100" cy="100" r="2" class="screw" />
          </g>
        </g>
      </defs>

      <g mask="url(#mask)" opacity=".65">
        <g transform="matrix(.866 .5 -.866 .5 400 -120)">
          <rect x="-200" y="-200" width="1000" height="1000" fill="url(#grid)" />
        </g>
      </g>

      <g transform="translate(215 0)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <svg x="20" y="25" width="68" height="32" viewBox="264 0 248 114">
            <image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAACtCAYAAADGZcfjAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAACAKADAAQAAAABAAAArQAAAADOh0+pAAAsHUlEQVR4Ae2dCZwU5Zn/3+oeYAZUFFAQVBTPeIAcivcV/W/UGANe8Uiy8U42MZo1ajygQY1Z3TUbszFeG49F4wGYaDw2RkHUBDV4RE288T4WAeWaYWa66/97Rlrbnqru9637+L2fzzPd/dbzPse3aqreeuutKkuxkAAJkAAJ5J6AfYXq175ErW8ptZVlqR0qthqlLDWyoNRGtlIbAND6kFYXUItQvwLytrLVW2i3EN9fKVrqbx0t6p11zlWLXdqxOkYCWNcsJEACJEACeSTQUVL742C9Pw7w+yD/bSADQ+AA8+pddCr+is85tqXubrugp4MQgiuaNCHADoAJLeqSAAmQQIoJrCyp4TgrPwJH5CORxm4xptIF37dYtrqln1IPWSXVHWMsuXXNDkBuVz0TJwESyAuBjunqVAzNn4QD/7ik5YyD0Me2rf5YUeqyAaWeUYKkhZjZeNgByOyqZWIkQAJ5JrC6pLbHQfU8DPF/I0UcPsJBaXo/W12PUQGZU8ASIgF2AEKES9MkQAIkEDWB9ulqb5ztXwy/u0ftO0B/nRit+HWbrc5nRyBAqnWm2AGoA8KfJEACJJBGAqtKajdMtPsNYt86jfG7xYyOwC/b+qkLrHPUJ246rPdGgB0Ab9zYigRIgAQSQUAm9hUsdQOCOSARAYUTRBl3D5zbf4q6NBzz+bTKDkA+1zuzJgESyACBjmnqcpwhn5GBVHRTWIzLG5PbSmqebgPquRNgB8CdDZeQAAmQQCIJtJfUHpjcdxuCG57IAEMOCpc6ZrZOUUeE7Cbz5tkByPwqZoIkQAJZIrBqmvov7Lj/JUs5ecxlFdp9rW2qetBj+9w3Ywcg95sAAZAACaSBwPKfqvVbutSjiHWrNMQbVYx4mNClrSV1dlT+suSHHYAsrU3mQgIkkEkCq6epQ3FP/+8ymVwASeFAtqDf2mpP60eqPQBzuTGB9zywkAAJkAAJJJUA7us/nwf/xmsHEyHHdyxXb+HdBqMaa3JpLQGOANTS4HcSIAESSBCB9mnqVoRzVIJCSn4oltqrbYp6JPmBxh8hRwDiXweMgARIgAR6EcCZ/wOo5MG/F5kmFbaah4ciTW6ixcUgwA4ANwMSIAESSBgBnPk/ivvd909YWKkJB7cJzsILkE5OTcAxBcpLADGBp1sSIAEScCKAg/881O/ptIx1hgQs9W1cDrjJsFVu1NkByM2qZqIkQAJJJ4CDv1y73iPpcaYpvoqtJuE1w7yDwmGl8RKAAxRWkQAJkEDUBHDwvwU+efAPGDzek3CnvCgpYLOZMMcOQCZWI5MgARJIMwE80/9niP/oNOeQ5NgxJ+CxVRepEUmOMY7Y2AGIgzp9kgAJkMAaAni072G4j51Psgt5i7DK6nH7dlUM2U2qzLMDkKrVxWBJgASyRKDjQrUlJmLNzFJOCc5lRMeL6v4Exxd5aOwARI6cDkmABEjgUwJ2ha+1jXRbwK2Vq6arMyP1mWBn7AAkeOUwNBIggewSwCt9r0d2w7KbYTIzw8uDLls5XY1NZnTRRsUOQLS86Y0ESIAEFJ5Zf5Cy1D8TRTwECra6Nx7PyfLKDkCy1gejIQESyAEB21Kzc5BmklMchk7Yz5McYBSxsQMQBWX6IAESIIE1BHC//3X42o9A4iWATtjpq0tq23ijiNc7OwDx8qd3EiCBHBHAAWc00j0hRyknOlV0AmYkOsCQg2MHIGTANE8CJEACVQIVq+dpf9Wf/IyZAJ6/MBbPYZgUcxixuWcHIDb0dEwCJJAnArjm/FXku12eck5DrngOw6/TEGcYMbIDEAZV2iQBEiCBOgIYbv5FXRV/JoPAUDwb4PRkhBJtFOwARMub3kiABHJIAC+jORxpj8ph6qlIGc8GuDgVgQYcJDsAAQOlORIgARKoJ4CX0VxeX8ffiSLQv326OjFREUUQTEsEPuiCBEiABBJNAE/l2wND9LvjTHA0HtCzOYKVJ/Sti+vDNiaK4UO9hb8fWhX1DCbyPVXuo/609rlqkU5SuO1vX+htrKNLnRgJ2GoKvMstmrkpsmGzkAAJkECuCNgltVZHQX1D2erbSHwPj8m/jw7DbeWCmjFgilrgZgNnlnPgZx+35axPDgGszwNbS/l5YRA7AMnZ9hgJCZBAyASW/VQN7tOpLsXZvBz4g3w17IuweWHblC/e5ifvoMdraN8JOS2aD4qApf6EdXhAUOaSbocdgKSvIcZHAiTgmwDO+Pt3KPUfOEif6ttYYwMLsVP9QetUdY+o4dLCxfB5buMmXJokAq2tah3rbLU8STGFFQsnAYZFlnZJgAQSQWBlSX29w1KLIzj4S76bYc7AHzqmqzvlByb/fVc+WdJDoL1DnZyeaP1FyhEAf/zYmgRIIMEEcAZ+Mw78x8QUIgYdVGtMvunWO4GX2qaqbbw3T09LdgDSs64YKQmQgCYB+wrVr2OpehLqO2g2oRoJfE6goEa1XaAWfl6RzW+8BJDN9cqsSCC3BJaW1Lo4+L8HADz453Yr8Jc4bveUxzZnvrADkPlVzARJID8EMNmvtdVS/0DGg/KTNTMNmgDmceTiBUHsAAS95dAeCZBAbAQw2e8pOJeH+LCQgB8Ce/tpnJa27ACkZU0xThIggYYEMOHvf6DwpYZKXEgCegQKq0t4KmTGCzsAGV/BTI8E8kAAb3M7ErP9j8tDrswxGgJlK/sPBGIHIJptiV5IgARCIoDr/i14hOtNIZmn2ZwSKFiqPeup82VAWV/DzI8EMk4AN9tfjRT7ZTxNphcxAbvw6dMcndziDVGf3UKPhz1hzmA6y2dJpDN8Rk0CJJBnAisuVkOL3eqDPDNg7qEQeB4PA/rCbaT27eMHVgpqrm3ZI+GxUuNVvmP+qVqCjsF7trJfKViFl/DWyL+1LFKPW6cs6KrRTdRXjgAkanUwGBIgARMCOPhfYqJPXRLQJHB5vV53UZ2Jk/0d6+urvzEMsDHGBcZYyjoQnQCFy1KqPESp7lnjPsLPeXgu9H3FgppjTVrwWrVN3J8cAYh7DdA/CZCAJwL21apPxweq01NjNiIBdwLdrbYaaJXUqlqVrlnj/o4DZgB3mVgLbUvd2WIXfmUd9uTrtT6i/s4OQNTE6Y8ESCAQAu3T1EkwdE0gxmiEBNYQwEHxDrzN8chaIDL8Xy7aH9fWBfT9LYwUXFboZ/3GOmTBFzocAdlvaIZ3ATTEw4UkQAIJJvCdBMfG0FJKoGKrXsP/5ULloJDS2QSjAb8sd9qLu2eOu8a+e3z/kPw4mmUHwBELK0mABJJMwL5ctSG+iUmOkbGlksD7/Utqfu/IC0f1rgu0phXzB05CR2BlT0fg9l0jeZQ1OwCBrkMaIwESiIJAxzK1E/xw/xUF7Hz56HVJqeeWP8veIzIM0hEorl7UNXvcRWH75D9Q2IRpnwRIIHgCBRXdDjn46GkxoQTKtrqqPrSuWRNk5v/g+vqQfxcwN+A83EGwtGvW2P3D8sUOQFhkaZcESCA8AhU1JjzjtJxTAvPXKvV+poRlVQ6Pkce6uK3wge5Z468LIwZ2AMKgSpskQALhErCUPIyFhQQCI4AzbsdnSuCugGMDc+LZkH2CjAasnjlmO88mHBqyA+AAhVUkQAKJJ7Be4iNkgGki0NVaUnfVB2zP3lmG/pPS2Vy3aBWfx2jAifVxev3NDoBXcmxHAiQQJ4G14nRO35kj4DjEXra7D0lepva13bPGXhlEXOwABEGRNkiABKImgAetspBAMATw3P5rnS3ZRzjXx11rfReXBP7gNwp2APwSZHsSIAESIIE0E3huwBT1dH0C9tXj+yhl7VVfn6DfB6MT8KSfeNgB8EOPbUmABOIisCQux/SbLQKY/HeWU0ad61tboz7pl5om4HLA407x69SxA6BDiTokQALJImCpD5MVEKNJKYEXMfnvfqfYW+zK7k71yauzdsZIgMPTC5tHyg5Ac0bUIAESSBgBPJ3tpYSFxHDSSMBSp7qFXbHtbd2WJbB+YvfM8b8zjYsdAFNi1CcBEoidgGWpP8ceBANINwFb3dI2RT3sloRlWRu4LUtkvWUf2jV7rOOzDNziZQfAjQzrSYAEEkegvaQ2WVlSExBYa+KCY0BpItCODeibDQO21cCGyxO40LKtc7pn73iobmgtuorUIwESIIGoCCwrqSF9LbVrRakD8CS28fArB/2+4r/nrIU3AQoKFo8E8MrfvaySwubVoFjqkwZLk7vILvzOnj16qDX5b//XLEh2AJoR4nISIIFICMjZPY7u31K2klevbi/HeBz8WUggUALYpr4/oKT+2tyovSKtW2DFbnkA+Y1pliMvATQjxOUkQAKhElg1TR0BeRZH+zdx8L8QzrYP1SGN55YAOpW/aJ2qfqUDAC/heUFHL4k6yHN016xx/9YsNnawmxHichIggVAI4KD/r9gByT3Y6ZpsFQoNGg2dgK1mtJWaXPevCWL17AnbF+3KczVVqftaVN0bW4f97R23wNkBcCPDehIggVAItE9Xx+BM/2oYT/pDVkLJn0ZjIGCrm3Dw/7apZ9xfL9fR1zdtlxR9TAp8pnj4grFu8fASgBsZ1pMACQRKoP0iNbJ9mpqPg//NMMyDf6B0aawBgfO9HPzFnq2s3zSwm/hFtmXviCcFHu4WKDsAbmRYTwIkEBiBjmnqB6qs3oDBiYEZpSESaEwAxz91aNtUdXFjNfelLX3VdCyV+agpLtYNbsGzA+BGhvUkQAKBEMCQ/33Yg14RiDEaIQE9Ai9WWtSI1pK6S0/dWcs6ZMEqHP9Pcl6amtoB5Znjf+gULecAOFFhHQmQgG8CeGDP8IKl5G1lw30bowES0CSAzuZZ/aeqyzTVtdQwjI7XBVsnaiknUsleUpz89BA8QfMLoxkcAUjkymJQJJBuAh0ltRUO/m8gCx78070q0xO9rW7FA35GBH3wFwAthz0towAydyWlxRpUnj32uPrgOQJQT4S/SYAEfBFYPV1thx3xszBS9GWIjUlAgwAOYnfgvPZcDPe/qqHuSwVD6d/FxIIrfRmJr/HbLYc9tUmte3YAamnwOwmQgC8CcuZvW+pFGOG+xRdJNm5C4CWMZV9bttX/rF1STR9528SW0WL77vFDyqvxwCrLdn2ToJHBCJUrBTWh76SnFlRd8p+0SoKfJEACvggsL6kNWiy1EEb6+zLExnkg4PYcfjkmybLVkOrxqRMH+zcxo38+HhX9yOo+6p51f6KWxg3JnrNPS3npxwcru/B1xLcLgt0YMcll9X5rPuMO0cn/rRgFOLq6oAq4+pufJEACJOCJAO7xfx0NN/PUOJuNOpGW2z62HcvkZTNuy1di2XJIr4IGeL4LltlKdHoXPMMWyxZjwQp8OtkvoPZDLG/HZ+/ln7Z5D0u6ehtfU1NR8nS5Cg53vdujHkfBJQ3alrv6uB/AK12qvLa03xa2/64sq6S6XW0lbIF0CtTSJYPAvW+nbQ0sFArrIES818raSNlWG1bMBrg8JpPx+kNnBNYkOgvWetBZF594QaEtT8XseelVSKmtKLYtG2Id9Kp0sBxXXkh+aZYESCCrBHDwvxW5yUt8Ml9wxPvYttUhrRuqx9X72I1v6LAfRX2aDlyZX2kpShDblqXuOKKgWl4aXLaL1+MwfVCg4Rfsg1omPX2f2HTqvQXqi8ZIgASyTQAH/2OR4YxsZ/l5dkVL7dh3Ss8kx88r+Y0EQiDQM9+g05Y5DkEeqz+7DMDbAENYaTRJAnkhYP9MDUSuuTn4I9fOPmupl/OyfplnvAS6uu2RiCDIg78kNLmaVdCGq3b5SQIkkAMCeMrfPRgED3aIMuncbHVDuY86BzvPQv8tMQN9ac/Er15RW6c0uIbeS5sVJPApAfvq8X3Ueqp/d0tlW0z2uBu1g4NmU1T2ptZhT7/JDkDQZGmPBHJCoL2k9sG5yZycpOuWpkxQc9uPymx2twls0kYm8X3k0l6WL4FlmezX2/6nE/0WYdlKLO29XNpYmKGAEQuX9phHqN7H7PXe8X1qW56j/ybaO44S2wW1GhPZPrDKDr6LyqpYalVrt1qkBjgsh1FEXcbcibJ8dSwnq27YR3jpKfbtRxTV0tcLePRVH9Vd7qvKxWFdqrKWZRcGWUV7/TWTAEdgo8CkwJ4HZGGuoxqI78NQ1w+fI/Bbnp3RAhHuqAqnoGPxPbwl8NehOQgnbFolARJICgHO+k/KmkhtHHKXgdMxCMd+tQxHf7lTQu5meB5aD5WL6u61zuu5eyH2hDtnjx1TrKgv25a1Mw6mW6O3JK8Mlsthcgtgn9gDbB7AHbgd8Egn+M2bUoMESCDXBPB2vwOxg7431xCYfBwE/ozRhdMGTFELonbeeee48QVbnY5xCbmGnvZnXbyGDsAW7ABEvRXRHwlkgADO/p9DGttnIBWmkEICuH5xV9s2arJ1ZIPLCAHl1T173Ek46J8Fc1sEZDIJZlYWV3YPZQcgCauCMZBAigisnK52wpnQEykKmaFmk8D7dlHt1P989W4Y6XXPGn8MHszzC9geEob9uG0Wy9ZImWzAQgIkQALaBIq2+nGqZmdpZ0bFlBHYEJMQX7cvV+taP+qZLxBI+PbMHbesWIXf2soeH4jBhBrptsobOc7wTGi8DIsESCABBHDwPyIBYTAEEhACfTuWB3cnSnn2uDPKVuFlbOOZPvgLOKtQ3JQdACHBQgIkoEVgVUkdrqVIJRKIjsBEzEk5wY87eYZ/96xxD+ExvJf7sZOmtrjVYjg7AGlaY4yVBGImUCioz94kFnModE8CtQQ8H7jt28eMKC9Z9haM7VtrMOvfK3ZlEDsAWV/LzI8EAiIgLymB7B6QOZohgSAJrNNRUl8xNdg5c8LYcrG4EO02NG2bdn1LFdZiByDta5Hxk0BEBFZPU5vB1dCI3NENCRgRwK2BmLWvX+TgX7Aq8jyBNDy4Rz8xTU3brti8C0ATFtVIIO8EsIPdNe8MmH+iCeylG509a/RGZVV5Slc/q3ocAcjqmmVeJBAwAcyMZgcgYKY0FyiBQfZlePtAk4JX7PYvq5ZnmqjlYjE7ALlYzUySBPwTwFPD+OQ//xhpITwCA1auVPKCnYalslo9BoXBDZVysNCyChYvAeRgRTNFEgiIwDYB2aEZEgiDQAGv0mttZLg8a9xUPOBnx0Y6eVmGly0u5ghAXtY28yQB/wQ4AdA/Q1oIj0BXd9+eVyw7elg9c9xoXMYqOS7MZ+Un7ADkc8UzaxIgARLIGoH2tVrVCrekCpa6zW1ZHusxEvIOOwB5XPPMmQQMCdil1L/+1DBjqqeQwGK3dwJ0zx77Lcxh4SWsmpVaUYXX2QGoAcKvJEACLgTWwQtRWUggyQRs9aRreLZ1oeuynC7oU+7+kB2AnK58pk0CJEACmSJgqfud8umePW4y6jdxWpbjuqVKdS9iByDHWwBTJwFtAssURlBZSCC5BFpb1Uyn6Cxbne9Un+c6/DO/ZR35Qic7AHneCpg7CWgSsEpqlaYq1UggDgKvWmer5fWO7d+PHY5rV2Pr6/P+G0zmCwN2APK+JTB/EiABEkg5AZzl3+WUQne3+r5TPeusecKAHQBuCSRAAroE3tRVpB4JREmgrNRv6/3J2ystZZ1UX8/fShXLHT0dJnYAuDWQAAloEcDeVN6cxkICiSKA69kf91eq14t9umaPm4hAhyQq2GQE8xGu//c8L4GPAk7GCmEUJJB4Ap0t6uQ+XT0vW9kYwVYSHzADzDoBmZi6AjeoHoM5Kr22xz4tbS+Uu9sfxVssBxXs3suzDqd3fhaulNirirb1rd7LWEMCJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACeSJgBZys2BsB6bPGrvxeBvlozW9+RE9gMFwOhNhrXJfx+S5EPllIgARIgARySsBvB2AHcJsE2RuyC6Q/xK28hwV/gfwRci/kHUhU5Wg46tRwVoTOM5CXNXSTqDIMQX0VcgBkd4h0xtxKBxbMhzwMuQvyNKTaScDX0ItsKwdBdHwWoPcB5BGIlzIAjYRLt0Zj2QZk/ct24KfI/5b8b/j9H5P28r+zCCId6eUQnTygFno5Eh7i7EjKupL9ycc+MpV1JNtXsyI60nH+czPFFCz/FmKcDOlqEqvkvBhychO9sBfr7r9N4lgNZfm/kuOQ/E+1Q6Issn8eDqlE6bTGl6zbt2t+a38dAs2fQQSc7Ly9iuxgo9iwZAdqEuO50E9bOR4BPwkxybNeVw4uP4dIJyKKMgpO6mNo9NvrwV9y2dLQ19XSyGdpQftG+Xhd9n+w+wRE1tV+kDiL1xyCbLeTTwAmsfzJp6+kNF+CQEzy3jHmwE1i9aIrHYDnIP8J2S2iXGVb8hJrkG3uMcl1EJRvCiFo6YX+yCQQD7om0M70YD+uJt+DY+m5muSnozsLNjcIOalNDeN+wEc8mxv6usKHr2pT6QDItq3D26/ObfCzc9VxhJ9+4w6i/Tif+cpImG4cf/DpKwnNJxvkW+VyS8yBV+OI6vMT5Hs2xO/oXSNssi1FlY+bn1mFRhHWLDsF32Uo6Js1dUF9lR3lf0DegEyAsDQnMAYqr0B+BWltrm6sITuJDyHnGLdkgzgIyFD845BnIf8URwD0mRoC53mIVIbg1/bQLq1N1kHgMsot+8B905qETtzNOgByjW0e5CodYz51RqK9DGNP9Wkn681lhEIun2wRQaKXwIccWNoi8EUX/gmMhon7ITK8OMi/OVrIGIHtkY/XEZPvZ4yFTjrrQ+khyBQd5TTqNOoADENCCyF7RpxYCf5ui9hnWtzNQKCXRRysDC3LZJEREfulO+8EvoymMldgP+8m2DKDBM7wkdOPfbRNe9NpSEBGBDJX3DoAQ5Gp7PQ3jiljGdJ8OCbfSXUrZ3bHxhTcYPh9AzIqJv90a05ARu8ehJxm3pQtMkhgAHI63kde66HtV320T3tTmRMQ1/43NHZOHQC5piy3hMm1+TjLXnB+U5wBJMj39Ygl7mu7sj3I7PP+CeLCUJoT+AVUTmquRo2MEzgxgPzkIJjnciOSH5glAE4dgHlIcMOEJCmTDr+bkFjiCkPy/+e4nNf5lZEAOatkSReBaxDu/ukKmdEGTOCcAOztARtbBGAnrSZkVO2itAbvFHd9B+AsKO3kpBhj3ZXwPSpG/3G63gzOJf8klV0QTN7PBJK0PnRj+V8o9tNVTpGelaJY4wr1/8GxzOkKosgxIs9FTsiyss31a6lZkzLJ699qfpt+XYUGv4fMhbwGKUNkJvJEyMGQ7SBey01oKL3PvJXbfSb8GNrfDZGHXMj6kcs7sh4OWCP1HUBUaxWZECOXJWSiGUswBLphZiWkduci3/tCgjhwy7qW7elQSBxFHj7zLsTrNlcfc5VNe/0C/u5FIMgJfHI56XsQ2V6TWN5DUE9Bao9ttXHKk/dGQraEyP+WaZFRgC9D/mTa0If+O2grl/Jk/x1UkTxeqDU2Gz9sDyI7LZ1h+m2gJxPZvPiQNvtDvBYTn3KbXRLKgQjCJO5aXXmSXbMefxt05PaW2nYm329FWz9lUzQ28feAD2ebG/q6woevalPZAXUZ+L2h2rDuU/5RZV3uCbkE8jbEhFu97k5oH1Spt93o978H5TRgOx2w1yju2mXy8Ja0lY0RcG0OQXz/QcQQTGK+3iA26QzLwdXEvuheZuDDTVW2JV2/f3YzElS97GB0g6nVW4B2sqMzKcdBudaG7nc5i/VadH2IXlI6AJKvSdyi2wnZHWJSNoGyl38C8SejRl7Lpmhokl/WOwC3GID8GnTljNqEX1U3yDOXqk2dzyA6VQaItFWz3gEQ7jrrx0TndW26wSiaxDbDg8uXDRn52RdVwzPpAMyvNgr6szocd4EHw4+izXiI6VCQrKCvePAnD7HYwUO7NDaRZ29LviZFhrZkeP8xk0bQfQuyNUQ6AabldNMG1A+EwF2wMhgy14O1L6PNOh7asUk6CeiMzppmthka7G3aKMH6kw1jkxPmTBTpAIh8wzCbT6AvQ5Jei0xI8rJhnuDVYcrayTU203IwGrxi2miNvlzGkc6cdCJMyokmytQNlICcFe0LMe3wSRDHyx+WzBM4GRm2aGa5GHpy+7du8XLSqGs7ar3n4dDkBCgpd8n55iQH/zGQQYaWjjbUd1K/CpV/cVrQoE6GPvNQ5DKJSZkJ5ftNGjjoyoS+Ux3qG1Wti4Wy/bDER2A/uC4bujft8Buap3pCCJxhEMd/QVdEt8hI0jBd5RToyf5Pt6zWVQxITzr7oRTpHe5vaPkf0L/PsI2b+o+wwKQTIENPMvQpvdWsFslRJuiZlNNMlBvoXotlF0E2aKBTv0gOQM/WV/J3ZARk3sePIZcbePwSdGUbi3IGvenokkE6VHUgMBF12zjUu1XJ//5HEPmUE0OdItvdv+oopkBHTmZ0i3CKsgyEs10g/QNwWoQNGe2Q43jP8NBu8sWgyO0IQRWZ3LCxgTHZMJcZ6KdR1XR9PI4k3w8w0athy2R4T+L9eYD+acqcwPVocilEOvQ6ReYADIW8oaMckM4msCPbSr8A7FmwIZc+oj4TCyD0yExMNfAks8zfXaN/Jz4P02wrlxjOhpjOA9M0H5naSHgaZeDtZQPdIFSlw25yotzM5wwofFOUZIchE8dMimwgQRbpjbB8TsB08t89nzcN5NsdsGLSAdg6EK804ofAx2gsozAyj0O3bA7FN3SVA9CbBBsiQRXpULwdlLGM2RmCfA40yKm2A38Z2ul2ANaC7rGQGw18JVH1BsOgnjDUT5p6RzUgOaPetPpD41OuRZhcK9EwSZU6AnIJwKQ8aqKsoStDQyZnVjJ/RM7IWOIlIKNpJkUOoGkuvKTgvvbk0qpukQnAM2uUZUTxzZrfzb6e10wh4uUmoxFy5v8QZB/DGH9vqJ9YdRkB6GMQ3esGulT1RqDNsNn7hvrN1OUfSDoA/ZoprlkuenJdyeQfT9M01QwIvGqgS9VsEzjFID255l9frkLFJfWVLr+3RP3OkKScFY9BLDIvoS/EqUjHcThkT8hYJ4Umda9gedSXAJqE5H2xdABMiowAsIRLwJSxqX640dN6XAQ643JMv4kicBSikVE53eI0efQaNNbtAIgfmQege9lA9MMsO8K4SFhlWliG47ArlwBMiunZqYlt6n5KwHQ4vTVmcKbxxhxuZt0PMMyM680QWErUzzeIU87aneZRLEH9gwZ2JkN3sIF+WlWfQ+A3pzV4p7ilA9DltMClboRLPauDIyAv7TEpMpkryCJDZyadiuXQ5/B/kGvAmy0ZijUpMnGQJVsEZPjbZBLxfzZI/6IGy5wW/dCpMmN1B2Qsn577PV8zTMr0rgFD87lXN51nsU/AxL4Ee27Xz5xcLXKqDKFOrt15LTJHwaSk8ex4N5MEoWv6f29onuoxEJCheN3SDsXfNlCei2XvN1hev+j0+oqM/Zb5Ah9mJKfPRv5lDsA/INsYJPYd6J5poE9VMwLPm6mrw6F/mmGbRupHNlrosOwZhzqdqqVQkp2Q7mWl9XSMuugMd6l3q5bY0lRkZM6kYy6dKZOde5pY5DVWebbD0QbJPwRdGTHo79JG/jfnQY5yWV5fvfYa3dvqF6T8t1wO2R3yYox5yG17CyGfHbh9xNIPbT/735cOwKOQSQYGT4DuWRA/Z2RVd3vgy08gOredyVmZbJTHQYLwDTOJLI8ZRrUh9PeBzIUEUU4xNPKIoX5VXdahyXocCX3ZBrxMehxVdar5mbYOgGkH8G1wSPvtvEHsDDU3h1SonWoY5cHQFwmynAFjWeoA3Ih8ToKYXCYPkmfVlpxk7Vr9EeSndAAeMDS4LvQvgEwzbOek/t+o3MppgUuddFZMDhouZhJd/Raik3tzBxhEeR10tzDQd1OVYTzTyTz3uxlrUi9zB1ZAdPPcALpynftliGkx6eCK7VdNHcSoPwy+pUNuUv5oohyQ7r2wcyVEzkD8FOkESln06Qf/riFwbgJITEQM20L+noBY/IQwH42PgchZdxJKdZsPLRb5Z5IzKxPZ2mc05xv6k9iO9+jTJK8kXN6QA7pJzKJ7kUc21WbDPfj0Oyy2wNDnFdVgDT5liFN68CY8dzCw76YqnWsTv7e4GWpS/zqWm+Qmuvs1sam72MTvz3WNRqwnw6u6efwh4th03X3VIAfdXL3qXa8btIGe11i8tltoEJtXVdmWdOOTDkmoRf45dYOp6n2MNht5jOowD/660cbr2UM1Zp3PJHQA5ACkE2u9zrc9rg+5b3ixB58nevRXbfYrDz5NRyiuNfQhl5m8bmfVvOQz7A7AJvDxDqR+G2j2W0ZegirNfNUu99J5CyrORnay0AGQy4a1rOP+3qcRcA/LTPKREVS5DDFrjdyBzycgJjZE93pImCVRHYAhyNQUkOh3QvYwpHSeR19XG/qpVTfJLQkdAIn9KYhJ3FXdn9UmrvF9NHS8jADJZQq/B0q5f7gat+7nq2iju4M52oP959AmiGLaAbhZ02kBej+FlCG6zGr1ztH0o6NWa7fZ9yx0AO7WgRKxzmbw14x91MuD3oeaxH+9C//3PHDa18VWENWJ6gBIQjMgJqBrde9CW7n206gchIWvQGrbmXwf2Mh4k2Umfn68xpZcdwlCmoTmungfLDGJu1ZXhoWbXffeEjq/8eHjbLT1W+QgWRu37nc5S/9aA+dDsexGj7aDyEtCM+0AyP+QTOgcVSdb4Ld0sn8AuR+iy8hJbwnaSwciqOLkw60uSx2AIPYLVRt+18V1MODGPK56mWQaZDHJQ45jTmUcKk3siO4ySF8nYwHUmXQAHgvAn6MJ2QirRa4Bv1v94fFThl/mQuRALzOph0HGQ3aBrAfxWuSs9ideG6OdrEzdsgqKcoCpZaPbtl5PbnG7EHJJ/QLN309Cb4KmrpOaXKaR60fPQmTdrA35EmR3iBxYvBY5kAz22riu3Tz83rOuTvfnJ1CcC5HtrQKRCaq7QnaAeC0boKGMiPgt0gGQ7Ug+k1KOQiC3BxiMyf/VL+H3tAB9B2WqA4Z0R7K6oCsHhSD2DX1gZy6kUUcWi5sWGQkKslPX1KGmwv7Qe1BTt5mayXZ2M4wd52Lw16g/1WWZW7VcSjjcbaGPeukAHKzZfgX0noYUNfU9q30PLQV2kmSh52w+bxhnPtIB8Fq8TMyLIte9vSbk0O5A1EURs46Phxzi81olB345YOj4jULnXq+JNGhnEncWRgBM8tXRfbgBW51FP4SSjp84dOTEI6hiEv+MJk5ldMLEnuge2sSml8XSATCNI3D9+rOTKxGUXDeVIceklH9KSiAe45CV5rW8h4bHQ2SoPinl3xGI3x1XbS734cerkC1qK2P67meUKaaQtdwuhFYYOzEt51RyJSCjVn7Kvxg2fh763YZtquoy6jGm+kPjcyJ0NoK8o6EbpcoRcPYXQ4cyajYIIvOeMl9kRb8GCby34cGm3+Gx6sqKM5fp1SB8fMrZU5w5VH3/r48cGjWdkID8ftsoQA/LpHOdhBEAuUwil37CKNXtQueTIwC9/4fn+Fgpe6GtDveqzjM+fFWb/tXQ51XVhj4/qznofM7Q8CWXo3Rs1eo8oGHXRCURIwBuAa+DBe2QWgBRfzft3brlIvVRx17rL4gOgORwZ8x5zJUgQizXwHYttyi/y0Ey6OuoSegAvIm8gpqr4bTqTdYROwC9t+85TlA16/4IPRP+39S020jtGEOfcsYscx38FpM8dToAcpL7AcTEruge6zeRmvaJ7gBInK2Qf0BMIQWhf7gEEGAJIiavNoLqAAiOuEYCfh/gumhk6n4s9MrZazvZSW3SKCiPy+LuAEiHMexiwpwdgN7b9hyPK2go2pmwl4mOQZXlMGTi23TSnVOcJv50OgDiY7xhHtUYhH0QJREdgEZnPbLRyIzxKHYkVaAr8GUsZGa1gp9fICCzqL/zhZrwf5wLF4eG76bHw1fw95GIfIkbmUG9HeQt+ZGRshp5fB0yKSP5MI3eBM7sXdWw5saGS80Wms5HOsfMfGTaC+BJRh1Ny2zTBlnQPwRJLINUe0FhfP53iKDCiFfXZpAjAFVE0guViSy6MXjR+zvsSwcwjlKCUy8xm7SZBx9tISYX9QiA3PJ5Voj5OJk24c0RgN7b9BwnqE3qZEhdTpRM2G/dxKbJ4mGGviVOv5PKTXLVHQGo5vyOh3xOrzb28ZmIEQCT+GXDOx9isjJ0dB+Gze1NAvGgqxNHWDphdACqCOQWuqAnbMr18KhHGar51H7Kmfl8SNDrRYb85Vpm2CWqDsCDSGQypBB2Qg72TdYNOwC9t+U5DkybVX0DCibcn29m0MNy05OPuzz4qG1ikq9pB2BvODKxX9WVOxz8lNR1AGqTPR4/ZAilCsP08wO0lR2CX4gw0bRY0DCNL0j9S5tG6F9BetizIKZnBtU829FW7hM/CJK0IqMQ10GWQKrxmn7KsLjM4v0aJKoiHWbTOBvpL4O9NyDSYb4Ish8k7tIo3vpl18YdrIv/+jij/P2ES0yNqk3/D6TDEHQ5GAZNOW3qIwgTX7IfNC03oIGJD9F919RJnf5DHnyaxthUXw6OforMMJ4IkQOQTKoYBdkQMgAipQpKYElP9EmI7MBehERZtoIzud4bdZGzssUQ+aeNorTCiZw57wuZANkGMgIyBFItEs/7kJchcmvQXMgCyCpIkouw3ByyD2Q0RHKTDuQ6ENnOqqUTX+RhH69DXoA8BnkOIp2jqIvE66fI/6d0ziQniV++J6lsiWAqGgHJulsK+UhDN2oVv+vIa7zVdWt6IJHh/G5Np0Xoyf950EViH2VgVEbDJE+v/4O6OUtcyyEfQkyKtJNt2eQYIfvalyC66wKqXyjV42TtvusLClH8+P+zR0gQvYu4pwAAAABJRU5ErkJggg==" width="512" height="173" />
          </svg>
          <g transform="translate(19 69)">
            <path d="M0 0H7M11 0H23M27 0H38" transform="translate(0 0)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0s" />
            <path d="M4 0H12M16 0H27" transform="translate(0 8)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0.28s" />
            <path d="M4 0H10M14 0H24M28 0H34" transform="translate(0 16)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0.56s" />
          </g>
          <circle cx="79" cy="76" r="12" class="socket" />
          <circle cx="79" cy="76" r="8.5" class="surface" />
          <path d="M79 70V76L83 79" class="clock-hand" />
          <circle cx="79" cy="76" r="1" class="ink-fill" />
        </g>
      </g>
      <g transform="translate(585 0)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <text x="19" y="62" class="ai-title">AI</text>
          <g transform="translate(67 32)">
            <path d="M0 0H6M10 0H21" transform="translate(0 0)" pathLength="100" class="code-line" style="animation-delay: 1.1s" />
            <path d="M3 0H9M13 0H21" transform="translate(0 9)" pathLength="100" class="code-line" style="animation-delay: 1.38s" />
            <path d="M3 0H12" transform="translate(0 18)" pathLength="100" class="code-line" style="animation-delay: 1.66s" />
          </g>
          <path d="M19 78H31M36 78H57M62 78H88" pathLength="100" class="code-line code-line--accent" style="animation-delay: 1.94s" />
          <path d="M19 86H28M33 86H49M56 86H72" pathLength="100" class="code-line" style="animation-delay: 2.22s" />
          <circle cx="87" cy="87" r="2.2" class="activity" />
        </g>
      </g>
      <g transform="translate(400 134)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <svg x="33" y="23" width="42" height="39" viewBox="0 0 370 346">
            <image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAXIAAAFaCAYAAAAD29ZSAAAO7ElEQVR4nO3dfYxlB1kG8GenS0PXAkKhiCGF8hFrQEUhArHBiohGgxSTRikfGq0aRCpGjCSNUSsgosSCfJUUTCxSEBIbiCgQ0hSTWjCIJA00WFhKE5WPboXWbndbOv5xd3Hczu7OvXPvfc97zu+XNIXpbnkS7jx9e56ZO3s2NzezgHOTnJnkO5OcnmRjkb8JAEmSu5J8I8ltST6X5OZ5fvPeOX7tHyX5pSRnzfM/AMDc7khybZJXJLnxZL94zw4u8ouTvDbJabuOBsA8NpNck+SCJAeO94tOVOQPT/LpJI9YejQA5nFvkpcn+cvt/uLxivypST6e5NSVxQJgXlclufDYD25X5M/I7JQ3YAIMzzVJnrn1A8eW9UOSfHibjwMwDD+W5A+3fuDYi3x/kkevLw8AC9hM8uOZXef/7/L+7ShxgA72JHn3t//Llov8YJL7VyQCYCEvTnLl0Yv8NVHiAN1clvzfRe7ZOEBPZx0t8nsze+YCQC+Xb2T2deNKHKCnn9xI8sjqFAAs7IyNzN6OFoCe9m1k9p7iAPR0ykY8HwdozXuqADSnyAGaU+QAzSlygOYUOUBzihygOUUO0JwiB2hOkQM0p8gBmlPkAM0pcoDmFDlAc4ocoDlFDtCcIgdoTpEDNKfIAZpT5ADNKXKA5hQ5QHOKHKA5RQ7QnCIHaE6RAzSnyAGaU+QAzSlygOYUOUBzihygOUUO0JwiB2hOkQM0p8gBmlPkAM0pcoDmFDlAc4ocoDlFDtCcIgdoTpEDNKfIAZpT5ADNKXKA5hQ5QHOKHKA5RQ7QnCIHaE6RAzSnyAGa20hyd3UIABa3keTr1SEAWNg9G0lurU4BwMLu2khyS3UKABZ2YM/m5maS3JtkT3EYAOb3pqNFfkOSJxSHAWB+Zxz98sPXl8YAYBFfzJZHK8nsq1fOqMsDwJyeleRjW78h6JKqJADM7eYkH0uSrRd5ktyU5LEViQDYsc0k5ya5Lrnvt+g/Lslt604EwFxekCMlnmz/XivnJLl9bXEAmMelSa7a+oFjH61stT/Jo1ccCICd+VaSF+WYEk9O/O6HZyd5f2bPYgCo85Uk359tSjw5+dvYXpDZ+PmvSw4FwMn9T5KXJPmuJJ893i/ayfuR70/y5MyG0CuTHFhGOgC2dU+STyR5cZLTk7ztZL/hRM/IT+b0JPuSnLbo3wCAJLPyPpjkjiSH5/3NuylyAAbAj3oDaE6RAzSnyAGaU+QAzSlygOYUOUBzihygOUUO0JwiB2hOkQM0p8gBmlPkAM0pcoDmFDlAc4ocoDlFDtCcIgdoTpEDNKfIAZpT5ADNKXKA5hQ5QHOKHKA5RQ7QnCIHaE6RAzSnyAGaU+QAzSlygOYUOUBzihygOUUO0JwiB2hOkQM0p8gBmlPkAM0pcoDm9lYHgDXad+SP0+KIGbvDSQ4mufPIfx41Rc6Y7Uvyu0lelOQxSfbUxqHI3Uk+meQ1ST5UnGUl9mxublZngGXbm+SKJC9MckpxFoblQJKXJ7myOMdS+ddLxub3k9ye5BejxLmvhyT56yQ3Jzm3OMvSuMgZk7ckeUl1CNo4nOR5GcHjFkXOGGwkuS7JU6uD0M5mklcmeV11kN1Q5IzBZUl+qzoEbd2b5EeSXF8dZFGKnO6en+Td1SFo784kDzvy53YUOd0dTHL/6hCMwrVJzqsOsQhftUJnb4wSZ3mekeSJ1SEW4SKns8NJ7lcdglH5VJKnVIeYl4ucri6KEmf5npSGvdguMBzxK9UBGKVTklxYHWJeHq3Q1bfiEGE1Pprk2dUh5uETgY6eGK9dVufs6gDzcpHT0R1JvqM6BKP1tSRnVoeYh6uGbi6OEme19lUHmJeLnE5OTXKoOgSjd1dmP3ykDRc5nXywOgAMkYucLs5J8rnqEExCu4tckdPFN5I8sDoEk9CuyD1aoYOXRYnDcbnIGToDJ+vmIoclM3DCSbjIGbLHJ/l8dQgmx0UOS/TP1QGgA0XOUL0syRnVIaADj1YYIgMnlTxagSX4QHUA6MRFztAYOKnmIoddMnDCnBQ5Q/LSGDhhbh6tMBQGTobCoxVY0NXVAaArFzlDYOBkSFzksAADJ+yCIqfar8bACbvi0QqVTk1yMA4KhsWjFZjD1fEahF1zkVPFwMlQuchhhwycsCSKnAoXxcAJS+PRCutm4GToPFqBk3hfvO5gqVzkrJOBkw5c5HAC11UHgDFS5KzLRUkeWh0CxsijFdbBwEknHq3ANt4brzVYGRc5q/bYJDdVh4A5uMjhGJ+oDgBjp8hZJd/BCWvg0QqrYuCkK49W4Ij3xOsL1sJFziqcneSL1SFgQS5yiIET1kqRs2y/nORh1SFgSjxaYZkMnIyBRytM2lXxmoK1c5GzLI9K8qXqELAELnIm61+qA8BUKXKW4YUxcEIZj1bYLQMnY+PRCpPzN/E6glIucnbDwMkYuciZFAMnDIAiZ1EXxsAJg+DRCoswcDJmHq0wCQZOGBAXOfMycDJ2B9LsJ1u5qpiXgZOxu6M6wLwUOfMwcDIFt1UHmJciZ6dOTXJldQhYg3+oDjAvRc5OvSteL4zfZpLLqkPMy9jJThg4mYovZ/Z6b8WFxU4YOJmKV1YHWIQi52SeHwMn0/Bfmf2Uq3Y8WuFE9iY5FP/AZxouTNMi9wnKifxVvEaYhlenaYknLnKOz8DJVFyd5HnVIXbDtcXxGDiZgjekeYkns2egcCwDJ2N3d5IXJHlfdZBl8GiFYxk4GbPNJB9K8gtp+J4qx+Mi51jvjBJnXO7JbO+5NskfJ7m5NM0KuMjZysA5DL+X5HB1iOZuTfKFJDcl+WpxlpVzkbOVgbPepUleVx2CXlzkHPXzSd5THWLiDiY5Pcm91UHoRZGTGDiH4mlJPlEdgn584pIk74jXQrVPRYmzIBc5Zyb5SnUI8oCM6MvhWC9XGJ+sDkBeFSXOLrjIp+2CJH9bHWLiDJzsmiKfLgPnMBg42TWfxNNl4Kz3mShxlsBFPk0GzmF4UJJvVoegPxfZNBk4670qSpwlcZFPj4GznoGTpVLk02LgHIanJ7m+OgTj4RN6Wq6I/8+rfSZKnCVzkU+HgXMYDJwsnetsOgyc9V4dJc4KuMin4bmZ/aRw6hg4WRlFPn57MysRP0Sk1o8m+Xh1CMbJo5XxuyJKvNoNUeKskIt83Aycw2DgZKVc5ONm4Kz3J1HirJiLfLwMnPUMnKyFIh+nvUnuTHK/6iATZ+BkLTxaGae3R4lXM3CyNi7y8TFwDoOBk7VxkY+PgbOegZO1cpGPy3OSfKA6xMQdSrIvBk7WSJGPx0aSu+LZeLXzklxbHYJp8WhlPN4cJV7thihxCrjIx8HAOQwGTkq4yMfBwFnvtVHiFHGR92fgrGfgpJQi783AOQznxbNxCnm00puBs56Bk3Iu8r4MnMNg4KSci7wvA2e9P40SZwBc5D0ZOOsZOBkMRd6PgXMYnpnkmuoQkHi00tGbosSr3RAlzoC4yHt5aJKvVYfAwMmwuMh7ub46AAZOhsdF3sezk3y4OsTEGTgZJEXeg4FzGAycDJJHKz28MUq82o1R4gyUi3z4DJzD8OAk/10dArbjIh8+A2e9P4sSZ8Bc5MP2E0k+Uh1i4gycDJ4iHy4D5zAYOBk8j1aG6w1R4tUMnLTgIh8mA+cwGDhpwUU+TAbOegZO2nCRD4+Bs56Bk1YU+bAYOIfhWUk+Vh0CdmrvLn7v6ZldLactKQvJJVHi1W6MEqeZeS7yxyb5gyQ/neSMlSWCWgZO2tnJRf74JO9N8oMrzgLV/jxKnIZOdpH/XZLnJtmznjhQxsBJWye6yPcnefSackC1n4kSp6ntLvKHJPlSkgesPQ3UuDHJ91aHgEVtV+T/keQRBVmgioGT1o79zs4PRokzLa+PEqe5rRf5uUn+qTALrJuBk1HYepFfVZYCajwnSpwROFrkFyZ5ZGUQWLMbk3y0OgQsw9FHK/+W5Adqo8BaGTgZjaMX+feVpoD1MnAyKns2NzeflOTT1UFgTQycjM5GksdVh4A1MnAyOhtJHl4dAtbEwMkobWT28yFhCp5eHQBWYSN+bifT8BcxcDJSSpwpOJTkFdUhYFUUOVNg4GTUFDljZ+Bk9BQ5Y2fgZPQUOWNm4GQSFDljZeBkMhQ5Y/WzMXAyEYqcMbopyUeqQ8C6KHLG6KnVAWCdFDljc1mSA9UhYJ0UOWNyKMnvVIeAdVPkjImBk0lS5IyFgZPJUuSMhYGTyVLkjMFbY+BkwhQ53R1O8pvVIaCSIqc7b1HL5ClyOjNwQhQ5vRk4IYqcvt4WAyckUeT0dCjJS6tDwFAocjo6PwZO+DZFTjc3JfnH6hAwJIqcbgyccAxFTieXx8AJ96HI6eJQkt+oDgFDpMjp4vwYOGFbipwO/j0GTjguRU4HT6sOAEOmyBm6N8fACSekyBmyu5NcXB0Chk6RM2Tnx8AJJ6XIGaqbknyoOgR0oMgZqqdXB4AuFDlD9PYkX68OAV0ocobm7iQvqQ4BnShyhub8GDhhLoqcITFwwgIUOUPiLWphAYqcobgivoMTFqLIGYLDSX69OgR0pcgZgufFwAkLU+RU2x8DJ+yKIqeat6iFXVLkVLoiyVerQ0B3ipwqBk5YEkVOlZ+LgROWQpFTYX+Sv68OAWOhyKlg4IQlUuSs2zti4ISl2sjsbUNhHQ4n+bXqEDA2G/EG/qyPgRNWYCPJrdUhmAQDJ6zIRpJbqkMwCQZOWJGNJNcn2awOwqi9MwZOWJk9m5ubSXJDkicUZ2GcDic5LZ6Nw8oc/fLD15emYMwMnLBiRy/yZPbVK2cUZmF89id5THUIGLut3xB0SVkKxuqHqwPAFGwt8suTfKEqCKNzaXyPAqzF1kcrRx1I8uCCLIzHfyb57uoQMBXbvdfKOUluX3cQRuObSR5XHQKmZLsi/2qSByb50nqjMAJfTvKgJHdWB4EpOdG7H56d5P3xzUKc3GaStyZ5VHUQmKLtnpEf62ih/9Dq49DQLUl+Kslnq4PAVO3k/cj3J3lyZs89r8xsDGW67snsq1HeleSsI38ocSi0k4v8eE5Psi+zb79mXO5NcjCzZ91PSfI9ST6f5NrKUMD2/hdSMgVow3dESwAAAABJRU5ErkJggg==" width="370" height="346" class="firmngin-mark" />
          </svg>
          <g transform="translate(19 78)">
            <path d="M0 0H7M11 0H23M27 0H38" pathLength="100" class="code-line code-line--accent" style="animation-delay: 2.5s" />
            <path d="M4 9H12M16 9H27" pathLength="100" class="code-line" style="animation-delay: 2.78s" />
          </g>
          <circle cx="87" cy="87" r="2.2" class="activity" />
        </g>
      </g>
    </svg>
  </figure>
</body>
</html>`;

// src/pi/prompt.ts
function composeSystemPrompt(input) {
  const name = String(input.agentName || "").trim();
  const platform = String(input.platformText || "").trim();
  const skills = String(input.skillsIndex || "").trim();
  const task = String(input.taskText || "").trim();
  const sections = [];
  if (name) sections.push(`You are "${name}", an Always-On agent in this workspace.`);
  if (platform) sections.push(platform);
  if (skills) sections.push(skills);
  if (task) sections.push(platform ? `# Owner instructions

${task}` : task);
  return sections.join("\n\n");
}
__name(composeSystemPrompt, "composeSystemPrompt");

// node_modules/@earendil-works/pi-agent-core/dist/stream-fn.js
var defaultStreamFn;
function getDefaultStreamFn() {
  if (!defaultStreamFn) {
    throw new Error("No default stream function configured. Pass streamFn explicitly or call setDefaultStreamFn().");
  }
  return defaultStreamFn;
}
__name(getDefaultStreamFn, "getDefaultStreamFn");

// node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js
var DEFAULT_AGENT_IDENTITY = { attribution: PI_ATTRIBUTION };
async function runAgentLoop(prompts, context, config, emit, signal, streamFn) {
  const initialMessages = declareToolChanges(context, prompts);
  const newMessages = [...initialMessages];
  const currentContext = {
    ...context,
    messages: [...context.messages, ...initialMessages]
  };
  await emit({ type: "agent_start" });
  await emit({ type: "turn_start" });
  for (const message of initialMessages) {
    await emit({ type: "message_start", message });
    await emit({ type: "message_end", message });
  }
  await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
  return newMessages;
}
__name(runAgentLoop, "runAgentLoop");
async function runLoop(initialContext, newMessages, initialConfig, signal, emit, streamFunction) {
  let currentContext = initialContext;
  let config = initialConfig;
  let lastCompletedTurn;
  let explicitContinuation = false;
  let pendingMessages = await config.getSteeringMessages?.() || [];
  while (true) {
    let hasMoreToolCalls = true;
    while (hasMoreToolCalls || pendingMessages.length > 0) {
      let preparedMessages = [];
      if (lastCompletedTurn) {
        const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
        if (nextTurnSnapshot) {
          currentContext = nextTurnSnapshot.context ?? currentContext;
          preparedMessages = nextTurnSnapshot.messages ?? [];
          config = {
            ...config,
            model: nextTurnSnapshot.model ?? config.model,
            reasoning: nextTurnSnapshot.thinkingLevel === void 0 ? config.reasoning : nextTurnSnapshot.thinkingLevel === "off" ? void 0 : nextTurnSnapshot.thinkingLevel
          };
        }
        if (pendingMessages.length === 0) {
          pendingMessages = await config.getSteeringMessages?.() || [];
        }
        await emit({ type: "turn_start" });
      }
      for (const message2 of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
        await emit({ type: "message_start", message: message2 });
        await emit({ type: "message_end", message: message2 });
        currentContext.messages.push(message2);
        newMessages.push(message2);
      }
      pendingMessages = [];
      const requestUpdate = await config.prepareRequest?.({
        context: currentContext,
        model: config.model,
        thinkingLevel: config.reasoning ?? "off"
      }, signal);
      if (requestUpdate) {
        currentContext = requestUpdate.context ?? currentContext;
        config = {
          ...config,
          model: requestUpdate.model ?? config.model,
          reasoning: requestUpdate.thinkingLevel === void 0 ? config.reasoning : requestUpdate.thinkingLevel === "off" ? void 0 : requestUpdate.thinkingLevel
        };
      }
      const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
      newMessages.push(message);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        lastCompletedTurn = {
          message,
          toolResults: [],
          context: currentContext,
          newMessages
        };
        await config.finishTurn?.(lastCompletedTurn, signal);
        await emit({ type: "turn_end", message, toolResults: [] });
        await emit({ type: "agent_end", messages: newMessages });
        return;
      }
      const toolCalls = message.content.filter((c) => c.type === "toolCall");
      const toolResults = [];
      hasMoreToolCalls = false;
      if (toolCalls.length > 0) {
        const executedToolBatch = message.stopReason === "length" ? await failToolCallsFromTruncatedMessage(toolCalls, emit) : await executeToolCalls(currentContext, message, config, signal, emit);
        toolResults.push(...executedToolBatch.messages);
        hasMoreToolCalls = !executedToolBatch.terminate;
        for (const result of toolResults) {
          currentContext.messages.push(result);
          newMessages.push(result);
        }
      }
      lastCompletedTurn = {
        message,
        toolResults,
        context: currentContext,
        newMessages
      };
      const decision = await config.finishTurn?.(lastCompletedTurn, signal);
      await emit({ type: "turn_end", message, toolResults });
      if (decision?.action === "end") {
        await emit({ type: "agent_end", messages: newMessages });
        return;
      }
      explicitContinuation = decision?.action === "continue";
      pendingMessages = await config.getSteeringMessages?.() || [];
      if (hasMoreToolCalls || pendingMessages.length > 0) {
        explicitContinuation = false;
      }
    }
    const followUpMessages = await config.getFollowUpMessages?.() || [];
    if (followUpMessages.length > 0) {
      explicitContinuation = false;
      pendingMessages = followUpMessages;
      continue;
    }
    if (explicitContinuation) {
      explicitContinuation = false;
      continue;
    }
    break;
  }
  await emit({ type: "agent_end", messages: newMessages });
}
__name(runLoop, "runLoop");
function declareToolChanges(context, pendingMessages) {
  let systemIndex = -1;
  for (let i = pendingMessages.length - 1; i >= 0; i--) {
    if (pendingMessages[i].role === "system") {
      systemIndex = i;
      break;
    }
  }
  const pending = pendingMessages[systemIndex];
  const baseline = pending ? pendingMessages.map((message, index2) => index2 === systemIndex ? withToolChanges(pending, NO_CHANGES) : message) : pendingMessages;
  const changes = getToolStateChanges(getCurrentTools([...context.messages, ...baseline]), (context.tools ?? []).map(toToolDeclaration));
  const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;
  if (pending) {
    if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length)
      return pendingMessages;
    return baseline.map((message, index2) => index2 === systemIndex ? withToolChanges(pending, changes) : message);
  }
  if (unchanged)
    return pendingMessages;
  const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
  const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
  const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
  return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}
__name(declareToolChanges, "declareToolChanges");
var NO_CHANGES = { toolsAdded: [], toolsRemoved: [] };
function withToolChanges(message, { toolsAdded, toolsRemoved }) {
  const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
  return {
    ...rest,
    ...toolsAdded.length > 0 ? { toolsAdded } : {},
    ...toolsRemoved.length > 0 ? { toolsRemoved } : {}
  };
}
__name(withToolChanges, "withToolChanges");
async function streamAssistantResponse(context, config, signal, emit, streamFunction) {
  let messages2 = context.messages;
  if (config.transformContext) {
    messages2 = await config.transformContext(messages2, signal);
  }
  const llmMessages = await config.convertToLlm(messages2);
  const llmContext = normalizeContext({ messages: llmMessages });
  const resolvedApiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : void 0) || config.apiKey;
  const response = await streamFunction(config.model, llmContext, {
    ...config,
    apiKey: resolvedApiKey,
    identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
    signal
  });
  const result = /* @__PURE__ */ __name(async () => Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" }), "result");
  let partialMessage = null;
  let addedPartial = false;
  for await (const event of response) {
    switch (event.type) {
      case "start":
        partialMessage = event.partial;
        context.messages.push(partialMessage);
        addedPartial = true;
        await emit({ type: "message_start", message: { ...partialMessage } });
        break;
      case "text_start":
      case "text_delta":
      case "text_end":
      case "thinking_start":
      case "thinking_delta":
      case "thinking_end":
      case "toolcall_start":
      case "toolcall_delta":
      case "toolcall_end":
        if (partialMessage) {
          partialMessage = event.partial;
          context.messages[context.messages.length - 1] = partialMessage;
          await emit({
            type: "message_update",
            assistantMessageEvent: event,
            message: { ...partialMessage }
          });
        }
        break;
      case "done":
      case "error": {
        const finalMessage2 = await result();
        if (addedPartial) {
          context.messages[context.messages.length - 1] = finalMessage2;
        } else {
          context.messages.push(finalMessage2);
        }
        if (!addedPartial) {
          await emit({ type: "message_start", message: { ...finalMessage2 } });
        }
        await emit({ type: "message_end", message: finalMessage2 });
        return finalMessage2;
      }
    }
  }
  const finalMessage = await result();
  if (addedPartial) {
    context.messages[context.messages.length - 1] = finalMessage;
  } else {
    context.messages.push(finalMessage);
    await emit({ type: "message_start", message: { ...finalMessage } });
  }
  await emit({ type: "message_end", message: finalMessage });
  return finalMessage;
}
__name(streamAssistantResponse, "streamAssistantResponse");
async function failToolCallsFromTruncatedMessage(toolCalls, emit) {
  const messages2 = [];
  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments
    });
    const finalized = {
      toolCall,
      result: createErrorToolResult(`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`),
      isError: true
    };
    await emitToolExecutionEnd(finalized, emit);
    const toolResultMessage = createToolResultMessage(finalized);
    await emitToolResultMessage(toolResultMessage, emit);
    messages2.push(toolResultMessage);
  }
  return { messages: messages2, terminate: false };
}
__name(failToolCallsFromTruncatedMessage, "failToolCallsFromTruncatedMessage");
async function executeToolCalls(currentContext, assistantMessage, config, signal, emit) {
  const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
  const hasSequentialToolCall = toolCalls.some((tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential");
  if (config.toolExecution === "sequential" || hasSequentialToolCall) {
    return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
  }
  return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}
__name(executeToolCalls, "executeToolCalls");
async function executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit) {
  const finalizedCalls = [];
  const messages2 = [];
  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments
    });
    const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
    let finalized;
    if (preparation.kind === "immediate") {
      finalized = {
        toolCall,
        result: preparation.result,
        isError: preparation.isError
      };
    } else {
      const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
      finalized = await finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal);
    }
    await emitToolExecutionEnd(finalized, emit);
    const toolResultMessage = createToolResultMessage(finalized);
    await emitToolResultMessage(toolResultMessage, emit);
    finalizedCalls.push(finalized);
    messages2.push(toolResultMessage);
  }
  return {
    messages: messages2,
    terminate: shouldTerminateToolBatch(finalizedCalls)
  };
}
__name(executeToolCallsSequential, "executeToolCallsSequential");
async function executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit) {
  const finalizedCalls = [];
  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments
    });
    const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
    if (preparation.kind === "immediate") {
      const finalized = {
        toolCall,
        result: preparation.result,
        isError: preparation.isError
      };
      await emitToolExecutionEnd(finalized, emit);
      finalizedCalls.push(finalized);
      continue;
    }
    finalizedCalls.push(async () => {
      if (signal?.aborted) {
        const finalized2 = {
          toolCall,
          result: createErrorToolResult("Operation aborted"),
          isError: true
        };
        await emitToolExecutionEnd(finalized2, emit);
        return finalized2;
      }
      const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
      const finalized = await finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal);
      await emitToolExecutionEnd(finalized, emit);
      return finalized;
    });
  }
  const orderedFinalizedCalls = await Promise.all(finalizedCalls.map((entry) => typeof entry === "function" ? entry() : Promise.resolve(entry)));
  const messages2 = [];
  for (const finalized of orderedFinalizedCalls) {
    const toolResultMessage = createToolResultMessage(finalized);
    await emitToolResultMessage(toolResultMessage, emit);
    messages2.push(toolResultMessage);
  }
  return {
    messages: messages2,
    terminate: shouldTerminateToolBatch(orderedFinalizedCalls)
  };
}
__name(executeToolCallsParallel, "executeToolCallsParallel");
function shouldTerminateToolBatch(finalizedCalls) {
  return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}
__name(shouldTerminateToolBatch, "shouldTerminateToolBatch");
function prepareToolCallArguments(tool, toolCall) {
  if (!tool.prepareArguments) {
    return toolCall;
  }
  const preparedArguments = tool.prepareArguments(toolCall.arguments);
  if (preparedArguments === toolCall.arguments) {
    return toolCall;
  }
  return {
    ...toolCall,
    arguments: preparedArguments
  };
}
__name(prepareToolCallArguments, "prepareToolCallArguments");
async function prepareToolCall(currentContext, assistantMessage, toolCall, config, signal, tools = currentContext.tools ?? []) {
  if (signal?.aborted) {
    return {
      kind: "immediate",
      result: createErrorToolResult("Operation aborted"),
      isError: true
    };
  }
  const tool = tools.find((t) => t.name === toolCall.name);
  if (!tool) {
    return {
      kind: "immediate",
      result: createErrorToolResult(`Tool ${toolCall.name} not found`),
      isError: true
    };
  }
  try {
    const preparedToolCall = prepareToolCallArguments(tool, toolCall);
    const validatedArgs = validateToolArguments(tool, preparedToolCall);
    if (config.beforeToolCall) {
      const beforeResult = await config.beforeToolCall({
        assistantMessage,
        toolCall,
        args: validatedArgs,
        context: currentContext
      }, signal);
      if (signal?.aborted) {
        return {
          kind: "immediate",
          result: createErrorToolResult("Operation aborted"),
          isError: true
        };
      }
      if (beforeResult?.block) {
        const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
        if (beforeResult.terminate === true) {
          result.terminate = true;
        }
        return {
          kind: "immediate",
          result,
          isError: true
        };
      }
    }
    return {
      kind: "prepared",
      toolCall,
      tool,
      args: validatedArgs
    };
  } catch (error) {
    return {
      kind: "immediate",
      result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
      isError: true
    };
  }
}
__name(prepareToolCall, "prepareToolCall");
function emitToolExecutionUpdate(toolCall, emit) {
  return (partialResult) => emit({
    type: "tool_execution_update",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: toolCall.arguments,
    partialResult
  });
}
__name(emitToolExecutionUpdate, "emitToolExecutionUpdate");
async function executePreparedToolCall(prepared, signal, onUpdate) {
  const updateEvents = [];
  let acceptingUpdates = true;
  const startedAt = performance.now();
  const elapsed = /* @__PURE__ */ __name(() => Math.round(performance.now() - startedAt), "elapsed");
  try {
    const result = await prepared.tool.execute(prepared.toolCall.id, prepared.args, signal, (partialResult) => {
      if (!acceptingUpdates)
        return;
      updateEvents.push(Promise.resolve(onUpdate(partialResult)));
    });
    const durationMs = elapsed();
    acceptingUpdates = false;
    await Promise.all(updateEvents);
    return { result, isError: result.isError === true, durationMs };
  } catch (error) {
    const durationMs = elapsed();
    acceptingUpdates = false;
    await Promise.all(updateEvents);
    return {
      result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
      isError: true,
      durationMs
    };
  } finally {
    acceptingUpdates = false;
  }
}
__name(executePreparedToolCall, "executePreparedToolCall");
async function finalizeExecutedToolCall(currentContext, assistantMessage, prepared, executed, config, signal) {
  let result = executed.result;
  let isError = executed.isError;
  if (config.afterToolCall) {
    try {
      const afterResult = await config.afterToolCall({
        assistantMessage,
        toolCall: prepared.toolCall,
        args: prepared.args,
        result,
        isError,
        context: currentContext
      }, signal);
      if (afterResult) {
        const structuredContent = afterResult.structuredContent ?? (afterResult.content ? void 0 : result.structuredContent);
        result = {
          ...result,
          content: afterResult.content ?? result.content,
          details: afterResult.details ?? result.details,
          usage: afterResult.usage ?? result.usage,
          terminate: afterResult.terminate ?? result.terminate
        };
        if (structuredContent === void 0)
          delete result.structuredContent;
        else
          result.structuredContent = structuredContent;
        isError = afterResult.isError ?? isError;
      }
    } catch (error) {
      result = createErrorToolResult(error instanceof Error ? error.message : String(error));
      isError = true;
    }
  }
  return {
    toolCall: prepared.toolCall,
    result,
    isError,
    durationMs: executed.durationMs
  };
}
__name(finalizeExecutedToolCall, "finalizeExecutedToolCall");
function createErrorToolResult(message) {
  return {
    content: [{ type: "text", text: message }],
    details: {}
  };
}
__name(createErrorToolResult, "createErrorToolResult");
async function emitToolExecutionEnd(finalized, emit) {
  await emit({
    type: "tool_execution_end",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    result: finalized.result,
    isError: finalized.isError,
    ...finalized.durationMs === void 0 ? {} : { durationMs: finalized.durationMs }
  });
}
__name(emitToolExecutionEnd, "emitToolExecutionEnd");
function createToolResultMessage(finalized) {
  return {
    role: "toolResult",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    // Untyped tools (JS extensions) can return results without content; normalize
    // so the null never enters session history or provider payloads.
    content: finalized.result.content ?? [],
    details: finalized.result.details,
    usage: finalized.result.usage,
    isError: finalized.isError,
    ...finalized.durationMs === void 0 ? {} : { durationMs: finalized.durationMs },
    timestamp: Date.now()
  };
}
__name(createToolResultMessage, "createToolResultMessage");
async function emitToolResultMessage(toolResultMessage, emit) {
  await emit({ type: "message_start", message: toolResultMessage });
  await emit({ type: "message_end", message: toolResultMessage });
}
__name(emitToolResultMessage, "emitToolResultMessage");

// src/runtime/turn.ts
var INTERACTIVE_LANE = "interactive";
var BACKGROUND_LANE = "background";
function normalizeLane(lane) {
  return String(lane || "").trim().toLowerCase() === BACKGROUND_LANE ? BACKGROUND_LANE : INTERACTIVE_LANE;
}
__name(normalizeLane, "normalizeLane");
function shouldConnectMcp(claim) {
  return claim.mcp_enabled !== false;
}
__name(shouldConnectMcp, "shouldConnectMcp");
function shouldFlushFirstDelta(firstDeltaFlushed) {
  return !firstDeltaFlushed;
}
__name(shouldFlushFirstDelta, "shouldFlushFirstDelta");
function classifyRunReport(status) {
  if (status >= 200 && status < 300) return "delivered";
  if (status === 408 || status === 429 || status >= 500) return "ambiguous";
  return "rejected";
}
__name(classifyRunReport, "classifyRunReport");
function shouldCompleteWake(outcome) {
  return outcome === "delivered";
}
__name(shouldCompleteWake, "shouldCompleteWake");
function turnBatchCapacity(active, handled, maxConcurrent, maxPerInvocation) {
  return Math.max(0, Math.min(
    maxConcurrent - active,
    maxPerInvocation - handled
  ));
}
__name(turnBatchCapacity, "turnBatchCapacity");
function interleaveByAgent(items, keyOf) {
  if (items.length < 2) return items.slice();
  const groups = /* @__PURE__ */ new Map();
  const order = [];
  for (const item of items) {
    const key = keyOf(item) || "";
    const group = groups.get(key);
    if (group) {
      group.push(item);
      continue;
    }
    groups.set(key, [item]);
    order.push(key);
  }
  if (order.length < 2) return items.slice();
  const out = [];
  for (let index = 0; out.length < items.length; index += 1) {
    for (const key of order) {
      const group = groups.get(key);
      if (group && group[index] !== void 0) out.push(group[index]);
    }
  }
  return out;
}
__name(interleaveByAgent, "interleaveByAgent");
function planLaneBatches(byLane, activeTurnsFor, capFor, handled, maxPerInvocation, keyOf) {
  const batches = [];
  const skipped = [];
  let reserved = 0;
  for (const [lane, laneItems] of byLane) {
    if (!laneItems || !laneItems.length) continue;
    const capacity = turnBatchCapacity(activeTurnsFor(lane), handled + reserved, capFor(lane), maxPerInvocation);
    if (capacity <= 0) {
      skipped.push(lane);
      continue;
    }
    const ordered = keyOf ? interleaveByAgent(laneItems, keyOf) : laneItems;
    const items = ordered.slice(0, capacity);
    batches.push({ lane, items });
    reserved += items.length;
  }
  return { batches, reserved, skipped };
}
__name(planLaneBatches, "planLaneBatches");

// src/pi/skills.ts
var LOAD_SKILL_PARAMETERS = Object.freeze({
  type: "object",
  properties: {
    name: { type: "string", description: "The skill's name, as listed in the skills index." }
  },
  required: ["name"],
  additionalProperties: false
});
function parseSkills(raw) {
  if (!Array.isArray(raw)) return [];
  const skills = [];
  const seen = /* @__PURE__ */ new Set();
  raw.forEach((entry, index) => {
    try {
      const skill = parseSkillEntry(entry, index);
      if (!skill) return;
      if (seen.has(skill.name)) {
        console.warn(`skill "${skill.name}" (entry ${index}) is declared more than once; keeping the first`);
        return;
      }
      seen.add(skill.name);
      skills.push(skill);
    } catch (error) {
      console.warn(`skill entry ${index} skipped (parse failed):`, error instanceof Error ? error.message : error);
    }
  });
  return skills;
}
__name(parseSkills, "parseSkills");
function parseSkillEntry(entry, index) {
  if (!isRecord3(entry)) {
    console.warn(`skill entry ${index} skipped: not an object`);
    return null;
  }
  const markdown = typeof entry.markdown === "string" ? entry.markdown : "";
  const frontmatter = markdown ? parseFrontmatter(markdown) : { fields: {}, body: "" };
  const name = firstString(entry.name, frontmatter.fields.name);
  if (!name) {
    console.warn(`skill entry ${index} skipped: no name (neither claim field nor frontmatter)`);
    return null;
  }
  const description = firstString(entry.description, frontmatter.fields.description);
  const body = firstString(entry.content) || frontmatter.body;
  if (!body) {
    console.warn(`skill "${name}" skipped: no content and no markdown body`);
    return null;
  }
  return { name: name.trim(), description: description || "", body };
}
__name(parseSkillEntry, "parseSkillEntry");
function renderSkillsIndex(skills) {
  if (!skills.length) return "";
  const lines = skills.map((skill) => `- ${skill.name}${skill.description ? `: ${skill.description}` : ""}`);
  return [
    "## Skills",
    "",
    "The following skills extend your capabilities. Before working in one of these areas, call the load_skill tool with the skill's name to read its full instructions.",
    "",
    ...lines
  ].join("\n");
}
__name(renderSkillsIndex, "renderSkillsIndex");
function createLoadSkillTool(skills) {
  if (!skills.length) return [];
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const tool = {
    name: "load_skill",
    label: "load_skill",
    description: "Load the full instructions of a skill listed in the skills index. Call this before working in the skill's area.",
    parameters: LOAD_SKILL_PARAMETERS,
    async execute(_toolCallId, params) {
      const name = isRecord3(params) ? params.name : void 0;
      if (typeof name !== "string" || !name.trim()) {
        throw new Error('The "name" argument must be a skill name from the skills index');
      }
      const skill = byName.get(name.trim());
      if (!skill) {
        throw new Error(`Skill "${name.trim()}" not found. Valid skills: ${[...byName.keys()].join(", ")}`);
      }
      const header = skill.description ? `# ${skill.name}

${skill.description}

` : `# ${skill.name}

`;
      return {
        content: [{ type: "text", text: `${header}${skill.body}` }],
        details: {}
      };
    }
  };
  return [tool];
}
__name(createLoadSkillTool, "createLoadSkillTool");
function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) return { fields: {}, body: markdown };
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (pair) fields[pair[1].toLowerCase()] = pair[2].trim().replace(/^['"]|['"]$/g, "");
  }
  return { fields, body: markdown.slice(match[0].length) };
}
__name(parseFrontmatter, "parseFrontmatter");
function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}
__name(firstString, "firstString");
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord3, "isRecord");

// src/pi/subagent.ts
var SUBAGENT_MAX_TURNS = 3;
var SUBAGENT_MAX_CALLS = 2;
var SUBAGENT_RESULT_LIMIT = 4e3;
var SPAWN_PARAMETERS = Object.freeze({
  type: "object",
  properties: {
    task: {
      type: "string",
      description: "A self-contained instruction for the sub-agent: what to find out, over which device/entity/time range, and what to report back. The sub-agent does not see this conversation."
    }
  },
  required: ["task"],
  additionalProperties: false
});
function createSpawnSubagentTool(options) {
  const maxCalls = Math.max(1, Math.floor(Number(options.maxCalls ?? SUBAGENT_MAX_CALLS) || SUBAGENT_MAX_CALLS));
  let spawned = 0;
  const tool = {
    name: "spawn_subagent",
    label: "spawn_subagent",
    description: `Delegate a self-contained read-only task to a sub-agent (max ${maxCalls} per run, ${SUBAGENT_MAX_TURNS} turns each). Use it when independent lookups can run separately, then combine the answers yourself.`,
    parameters: SPAWN_PARAMETERS,
    async execute(_toolCallId, params) {
      const task = isRecord4(params) && typeof params.task === "string" ? params.task.trim() : "";
      if (!task) {
        throw new Error('The "task" argument must describe the work the sub-agent should do');
      }
      if (spawned >= maxCalls) {
        throw new Error(`Sub-agent limit reached (${maxCalls} per run). Do the remaining work yourself.`);
      }
      spawned += 1;
      const result = await options.runTask(task);
      return {
        content: [{ type: "text", text: truncate(result || "The sub-agent returned no answer.", SUBAGENT_RESULT_LIMIT) }],
        details: {}
      };
    }
  };
  return [tool];
}
__name(createSpawnSubagentTool, "createSpawnSubagentTool");
function createSubagentRunner(options) {
  const maxTurns = Math.max(1, Math.floor(Number(options.maxTurns ?? SUBAGENT_MAX_TURNS) || SUBAGENT_MAX_TURNS));
  return async (task) => {
    let finalText = "";
    let turns = 0;
    let last;
    const config = {
      model: options.model,
      convertToLlm: /* @__PURE__ */ __name((messages2) => messages2.filter(
        (message) => message.role === "system" || message.role === "user" || message.role === "assistant" || message.role === "toolResult"
      ), "convertToLlm"),
      toolExecution: "sequential",
      getSteeringMessages: /* @__PURE__ */ __name(async () => [], "getSteeringMessages"),
      getFollowUpMessages: /* @__PURE__ */ __name(async () => [], "getFollowUpMessages"),
      finishTurn: /* @__PURE__ */ __name((turn) => {
        turns += 1;
        const message = turn.message;
        last = message;
        const usedTools = message.content.some((block) => block.type === "toolCall");
        if (!usedTools) {
          const text = contentText(message.content);
          if (text) finalText = text;
        }
        return turns >= maxTurns ? { action: "end" } : void 0;
      }, "finishTurn")
    };
    await runAgentLoop(
      [
        { role: "system", content: subagentPrompt(options.systemPrompt), timestamp: Date.now() },
        { role: "user", content: task, timestamp: Date.now() }
      ],
      { messages: [], tools: options.tools },
      config,
      // Inner turns are not streamed: the parent's run shows one tool call and
      // one summary, which is what the reader needs.
      async () => {
      },
      options.signal,
      createStreamFn({
        budget: options.budget,
        connection: options.connection,
        signal: options.signal,
        runId: options.runId
      })
    );
    if (last && (last.stopReason === "error" || last.stopReason === "aborted")) {
      throw new Error(`The sub-agent stopped before answering (${last.stopReason}).`);
    }
    return finalText.trim();
  };
}
__name(createSubagentRunner, "createSubagentRunner");
function subagentPrompt(parentSystemPrompt) {
  const rules = [
    "# Sub-agent",
    "You are a sub-agent working on one delegated task. Finish it and reply with the result \u2014 never hand work back or ask what to do next.",
    "Your tools are read-only: report what you find, never change device state."
  ].join("\n");
  return parentSystemPrompt ? `${parentSystemPrompt}

${rules}` : rules;
}
__name(subagentPrompt, "subagentPrompt");
function truncate(text, limit) {
  const value = String(text || "");
  return value.length > limit ? `${value.slice(0, limit)}
\u2026[truncated]` : value;
}
__name(truncate, "truncate");
function isRecord4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord4, "isRecord");

// src/pi/engine.ts
var THINKING_TEXT_LIMIT = 8e3;
async function executeTurnPi(agentId, claim, events, deps, signal) {
  const modelId = claim.model;
  if (!modelId) throw new ApiError(0, "Agent config has no model", "CONFIG_INVALID");
  const { protocol } = deps.connection;
  const mcpStartedAt = Date.now();
  const mcpEnabled = shouldConnectMcp(claim);
  const mcp = mcpEnabled ? await deps.connectMcp(agentId, signal) : null;
  console.log({
    event: "run.stage",
    run_id: claim.run_id,
    stage: "mcp_preflight",
    duration_ms: Date.now() - mcpStartedAt,
    enabled: mcpEnabled
  });
  const skills = parseSkills(claim.skills);
  const skillsIndex = renderSkillsIndex(skills);
  const systemPrompt = composeSystemPrompt({
    agentName: claim.agent_name,
    platformText: claim.platform_prompt,
    skillsIndex,
    taskText: claim.task_prompt
  });
  const baseTools = [...mcp ? mapMcpTools(mcp) : [], ...createLoadSkillTool(skills)];
  const model = buildPiModel(claim, protocol, deps.connection.baseUrl);
  const tools = [
    ...baseTools,
    ...createSpawnSubagentTool({
      runTask: createSubagentRunner({
        systemPrompt,
        tools: baseTools,
        model,
        connection: deps.connection,
        budget: deps.budget,
        runId: claim.run_id,
        signal
      })
    })
  ];
  const now = Date.now();
  const history = (claim.history || []).filter((item) => item.role === "user" || item.role === "assistant").map(
    (item) => item.role === "user" ? { role: "user", content: item.content || "", timestamp: now } : {
      role: "assistant",
      content: [{ type: "text", text: item.content || "" }],
      api: protocol === "anthropic" ? "anthropic-messages" : "openai-completions",
      provider: String(claim.provider || "") || "custom",
      model: claim.model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      stopReason: "stop",
      timestamp: now
    }
  );
  const promptMessage = { role: "system", content: systemPrompt, timestamp: Date.now() };
  const userMessage = { role: "user", content: claim.message?.content || "", timestamp: Date.now() };
  const maxSteps = Number.isFinite(deps.maxSteps) && deps.maxSteps >= 1 ? Math.floor(deps.maxSteps) : 1;
  let assistantTurns = 0;
  let toolLoopHit = false;
  let finalContent = "";
  let finalAssistant;
  const config = {
    model,
    // Transcript messages are already LLM-compatible pi Messages; pass the
    // standard roles through unchanged.
    convertToLlm: /* @__PURE__ */ __name((messages2) => messages2.filter(
      (message) => message.role === "system" || message.role === "user" || message.role === "assistant" || message.role === "toolResult"
    ), "convertToLlm"),
    toolExecution: "sequential",
    getSteeringMessages: /* @__PURE__ */ __name(async () => [], "getSteeringMessages"),
    getFollowUpMessages: /* @__PURE__ */ __name(async () => [], "getFollowUpMessages"),
    finishTurn: /* @__PURE__ */ __name((turn) => {
      assistantTurns++;
      const message = turn.message;
      finalAssistant = message;
      const usedTools = message.content.some((block) => block.type === "toolCall");
      if (usedTools) {
        finalContent = "";
      } else {
        const text = contentText(message.content);
        if (text) finalContent = text;
      }
      if (assistantTurns >= maxSteps) {
        toolLoopHit = usedTools;
        return { action: "end" };
      }
    }, "finishTurn")
  };
  await runAgentLoop(
    [promptMessage, userMessage],
    { messages: history, tools },
    config,
    mapAgentEvents(events, signal),
    signal,
    createStreamFn({
      budget: deps.budget,
      connection: deps.connection,
      signal,
      runId: claim.run_id
    })
  );
  if (finalAssistant && (finalAssistant.stopReason === "error" || finalAssistant.stopReason === "aborted")) {
    throw turnFailure(finalAssistant);
  }
  await events.flush("bestEffort", signal);
  return { content: finalContent, toolLoopHit };
}
__name(executeTurnPi, "executeTurnPi");
function mapAgentEvents(events, signal) {
  let thinkingStartedAt = 0;
  let thinkingText = "";
  return async (event) => {
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      if (update.type === "text_delta") {
        await events.pushDelta(update.delta, signal);
        return;
      }
      if (update.type === "thinking_start") {
        thinkingStartedAt = Date.now();
        thinkingText = "";
        await events.pushAndFlush("thinking.start", "", signal);
        return;
      }
      if (update.type === "thinking_delta") {
        if (thinkingText.length < THINKING_TEXT_LIMIT) thinkingText += update.delta;
        return;
      }
      if (update.type === "thinking_end") {
        const duration = thinkingStartedAt > 0 ? Date.now() - thinkingStartedAt : 0;
        thinkingStartedAt = 0;
        await events.pushAndFlush(
          "thinking.stop",
          JSON.stringify({ duration_ms: duration, content: thinkingText.slice(0, THINKING_TEXT_LIMIT) }),
          signal
        );
        thinkingText = "";
      }
      return;
    }
    if (event.type === "tool_execution_start") {
      await events.pushAndFlush("tool.call", JSON.stringify({ name: event.toolName, arguments: event.args }), signal);
      return;
    }
    if (event.type === "tool_execution_end") {
      const text = toolResultText(event.result);
      await events.pushAndFlush(
        "tool.result",
        event.isError ? JSON.stringify({ name: event.toolName, error: text }) : JSON.stringify({ name: event.toolName, summary: summarize(text) }),
        signal
      );
    }
  };
}
__name(mapAgentEvents, "mapAgentEvents");
function toolResultText(result) {
  const content = result?.content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("\n") : "";
}
__name(toolResultText, "toolResultText");
function turnFailure(message) {
  const text = message.errorMessage || "Model provider request failed";
  const diagnostic = message.diagnostics?.find((item) => item.type === "model_request_failed");
  const rawDetails = diagnostic?.details;
  const details = isRecord5(rawDetails) ? rawDetails : void 0;
  const status = typeof details?.status === "number" ? details.status : void 0;
  const errorCode = typeof details?.errorCode === "string" ? details.errorCode : void 0;
  if (status !== void 0) {
    return new ApiError(status, text, errorCode || "MODEL_REQUEST_FAILED");
  }
  return new Error(text);
}
__name(turnFailure, "turnFailure");
function buildPiModel(claim, protocol, baseUrl) {
  return {
    id: claim.model,
    name: claim.model,
    api: protocol === "anthropic" ? "anthropic-messages" : "openai-completions",
    provider: String(claim.provider || "") || "custom",
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 0,
    maxTokens: 0
  };
}
__name(buildPiModel, "buildPiModel");
function isRecord5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord5, "isRecord");

// src/runtime/diagnostics.ts
function runtimeTrace(env, version, trigger) {
  const backend = resolveBackendUrl(env);
  const development = String(env.ENVIRONMENT || "").trim().toLowerCase() === "development";
  let origin = "", path = "", valid = false;
  try {
    const url = new URL(backend);
    valid = ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    origin = url.origin;
    path = url.pathname.replace(/fng_[a-z0-9_-]+/gi, "[redacted]");
  } catch {
  }
  return {
    invocation_id: crypto.randomUUID(),
    worker_version: version,
    trigger,
    environment: development ? "development" : "production",
    backend_origin: origin,
    backend_base_path: path,
    backend_source: development && String(env.URL_BACKEND_DEV || "").trim() ? "URL_BACKEND_DEV" : "URL_BACKEND",
    backend_configured: Boolean(backend),
    backend_valid: valid,
    token_configured: !isPlaceholderToken(env.WORKER_TOKEN || ""),
    dev_override_ignored: !development && Boolean(String(env.URL_BACKEND_DEV || "").trim())
  };
}
__name(runtimeTrace, "runtimeTrace");
function logRuntimeTrace(trace, event, fields = {}, failed = false) {
  const entry = { event, ...trace, ...fields };
  if (failed) console.error(entry);
  else console.log(entry);
}
__name(logRuntimeTrace, "logRuntimeTrace");
function safeId(value) {
  return value && /^[a-f0-9-]{16,64}$/i.test(value) ? value : "";
}
__name(safeId, "safeId");
async function boundedJson(response) {
  if (!response.body) return null;
  if (!response.headers.get("content-type")?.includes("application/json")) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    try {
      const value = JSON.parse(text + decoder.decode());
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  } finally {
    reader.releaseLock();
  }
}
__name(boundedJson, "boundedJson");
async function traceRegistration(trace, backend, token, kind, payload, budget) {
  const traceId = crypto.randomUUID();
  const started = Date.now();
  const fields = { trace_id: traceId, endpoint: `/api/v1/agent-runtime/worker/${kind}` };
  logRuntimeTrace(trace, `runtime.${kind}.start`, fields);
  let status = 0, backendRequestId = "", cfRay = "", responseFormat = "";
  try {
    await withRequestTimeout(async (signal) => {
      const response = await fetchWithBudget(budget, runtimePath(backend, `/${kind}`), {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Trace-Id": traceId },
        body: JSON.stringify(payload)
      }, "bestEffort");
      status = response.status;
      backendRequestId = safeId(response.headers.get("x-request-id"));
      const ray = response.headers.get("cf-ray") || "";
      cfRay = /^[a-f0-9]{8,32}-[a-z]{3}$/i.test(ray) ? ray : "";
      responseFormat = response.headers.get("content-type")?.includes("application/json") ? "json" : "non_json";
      const body = await boundedJson(response);
      const code = typeof body?.error === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(body.error) ? body.error : "";
      const timestamp = typeof body?.data?.last_heartbeat_at === "string" ? body.data.last_heartbeat_at : "";
      const heartbeatAt = timestamp.length < 40 && Number.isFinite(Date.parse(timestamp)) ? timestamp : "";
      logRuntimeTrace(trace, `runtime.${kind}.response`, {
        ...fields,
        status,
        duration_ms: Date.now() - started,
        backend_request_id: backendRequestId,
        cf_ray: cfRay,
        response_format: responseFormat,
        error_code: code,
        ok: response.ok,
        workspace_id: safeId(typeof body?.data?.workspace_id === "string" ? body.data.workspace_id : null),
        worker_id: safeId(typeof body?.data?.worker_id === "string" ? body.data.worker_id : null),
        ...kind === "heartbeat" ? { persistence_ack: Boolean(heartbeatAt), last_heartbeat_at: heartbeatAt } : {},
        legacy_endpoint: kind === "handshake" && status === 404
      }, !response.ok || kind === "heartbeat" && !heartbeatAt);
    }, 15e3, "registration_timeout");
  } catch (error) {
    const timeout = error instanceof Error && error.message === "registration_timeout";
    logRuntimeTrace(trace, `runtime.${kind}.failed`, {
      ...fields,
      status,
      duration_ms: Date.now() - started,
      backend_request_id: backendRequestId,
      cf_ray: cfRay,
      response_format: responseFormat,
      failure: timeout ? "timeout" : "network_or_response_failure"
    }, true);
  }
}
__name(traceRegistration, "traceRegistration");

// src/runtime/pending-report.ts
var PENDING_REPORT_TTL_MS = 30 * 6e4;
var MAX_PENDING_REPORTS = 32;
var MAX_PENDING_CONTENT_BYTES = 48 * 1024;
function pendingReportFor(state, runId, now) {
  const report = state?.reports?.[runId];
  if (!report) return null;
  return now - report.recorded_at > PENDING_REPORT_TTL_MS ? null : report;
}
__name(pendingReportFor, "pendingReportFor");
function recordPendingReportState(state, runId, report, now) {
  const reports = liveReports(state, now);
  const content = report.content || report.output || "";
  reports[runId] = {
    status: report.status,
    // undefined fields are dropped by JSON.stringify, and the backend decodes
    // the report strictly: absent is correct, empty is not.
    content: content && utf8Length(content) <= MAX_PENDING_CONTENT_BYTES ? content : void 0,
    error_code: report.error_code || void 0,
    error_message: report.error_message || void 0,
    // Stored, never recomputed: the replay must PATCH the same value.
    tool_loop_hit: report.tool_loop_hit === true,
    recorded_at: now
  };
  return { reports: boundReports(reports) };
}
__name(recordPendingReportState, "recordPendingReportState");
function clearPendingReportState(state, runId, now) {
  const reports = liveReports(state, now);
  delete reports[runId];
  return { reports };
}
__name(clearPendingReportState, "clearPendingReportState");
function toTerminalReport(pending) {
  return {
    status: pending.status,
    content: pending.content || void 0,
    error_code: pending.error_code || void 0,
    error_message: pending.error_message || void 0,
    tool_loop_hit: pending.tool_loop_hit === true
  };
}
__name(toTerminalReport, "toTerminalReport");
function liveReports(state, now) {
  return Object.fromEntries(
    Object.entries(state?.reports || {}).filter(([, report]) => now - report.recorded_at <= PENDING_REPORT_TTL_MS)
  );
}
__name(liveReports, "liveReports");
function boundReports(reports) {
  const newest = Object.entries(reports).sort((a, b) => b[1].recorded_at - a[1].recorded_at).slice(0, MAX_PENDING_REPORTS);
  return Object.fromEntries(newest);
}
__name(boundReports, "boundReports");
function utf8Length(value) {
  return new TextEncoder().encode(value).length;
}
__name(utf8Length, "utf8Length");

// src/runtime/wake-route.ts
function normalizeWorkerBaseUrl(raw) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  const literal = raw.toLowerCase();
  if (literal !== parsed.origin && literal !== `${parsed.origin}/`) return null;
  return parsed.origin;
}
__name(normalizeWorkerBaseUrl, "normalizeWorkerBaseUrl");
function normalizeWakeCallbackUrl(raw) {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const valid = parsed.protocol === "https:" && parsed.pathname === "/v1/wake" && !parsed.search && !parsed.hash && !parsed.username && !parsed.password;
    return valid ? `${parsed.origin}${parsed.pathname}` : null;
  } catch {
    return null;
  }
}
__name(normalizeWakeCallbackUrl, "normalizeWakeCallbackUrl");
function resolveWakeCallbackUrl(env) {
  const base = String(env.baseUrl ?? "").trim();
  if (base) {
    const origin = normalizeWorkerBaseUrl(base);
    return origin ? { url: `${origin}/v1/wake`, source: "worker_base_url" } : { url: null, source: null };
  }
  const legacy = normalizeWakeCallbackUrl(String(env.callbackUrl ?? "").trim());
  return legacy ? { url: legacy, source: "wake_callback_url" } : { url: null, source: null };
}
__name(resolveWakeCallbackUrl, "resolveWakeCallbackUrl");
function classifyRuntimeRoute(method, path, search = "") {
  const normalizedMethod = method.toUpperCase();
  if (search !== "") return "not_found";
  if (path === "/v1/wake") {
    return normalizedMethod === "POST" ? "wake" : "method_not_allowed";
  }
  if (path === "/v1/schedules") {
    return normalizedMethod === "POST" ? "schedules" : "method_not_allowed";
  }
  if (path === "/v1/chat-storage") {
    return normalizedMethod === "POST" ? "chat_storage" : "method_not_allowed";
  }
  if (path === "/" && normalizedMethod === "GET") return "health";
  return "not_found";
}
__name(classifyRuntimeRoute, "classifyRuntimeRoute");

// src/runtime/schedule-ownership.ts
function scheduleSyncOwnsAgent(desired) {
  return desired !== null;
}
__name(scheduleSyncOwnsAgent, "scheduleSyncOwnsAgent");

// src/runtime/title.ts
var TITLE_INSTRUCTION = [
  "You name chat threads.",
  "Reply with only a title for the message below: at most 6 words, in the same language as the message.",
  "No quotes, no trailing punctuation, no explanation, no markdown."
].join(" ");
var TITLE_INPUT_MAX_CHARS = 600;
var TITLE_MAX_WORDS = 8;
var TITLE_MAX_CHARS = 60;
function shouldNameConversation(claim) {
  if (normalizeLane(claim.lane) !== INTERACTIVE_LANE) return false;
  return Array.isArray(claim.history) && claim.history.length === 0;
}
__name(shouldNameConversation, "shouldNameConversation");
function titleInput(content) {
  return String(content || "").replace(/\s+/g, " ").trim().slice(0, TITLE_INPUT_MAX_CHARS);
}
__name(titleInput, "titleInput");
function cleanConversationTitle(raw) {
  const firstLine = String(raw || "").split("\n").map((line) => line.trim()).find((line) => line.length > 0) || "";
  const unquoted = firstLine.replace(/^(?:title|judul)\s*[:=-]\s*/i, "").replace(/^[#>*\-\s]+/, "").replace(/^["'`*_]+|["'`*_]+$/g, "").replace(/\s+/g, " ").trim();
  if (!unquoted) return "";
  const suffix = /[\s,;:.!?\-–—]+$/;
  const words = unquoted.split(" ").slice(0, TITLE_MAX_WORDS).join(" ").replace(suffix, "");
  if (!words) return "";
  if (words.length <= TITLE_MAX_CHARS) return words;
  const clipped = words.slice(0, TITLE_MAX_CHARS);
  const lastSpace = clipped.lastIndexOf(" ");
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).replace(suffix, "").trim();
}
__name(cleanConversationTitle, "cleanConversationTitle");

// src/durable/agent.ts
import { DurableObject } from "cloudflare:workers";

// node_modules/agents/dist/current-agent-DhoDkSnH.js
import { AsyncLocalStorage } from "node:async_hooks";
var __DO_NOT_USE_WILL_BREAK__agentContext = new AsyncLocalStorage();
function runInLifecycleHostContext(context, operation) {
  return __DO_NOT_USE_WILL_BREAK__agentContext.run({
    agent: context.host,
    connection: context.connection,
    request: context.request,
    email: void 0
  }, operation);
}
__name(runInLifecycleHostContext, "runInLifecycleHostContext");
function runWithoutCurrentAgent(operation) {
  return __DO_NOT_USE_WILL_BREAK__agentContext.exit(operation);
}
__name(runWithoutCurrentAgent, "runWithoutCurrentAgent");

// node_modules/agents/dist/capability-CMhH_2MI.js
var installedServices = /* @__PURE__ */ new WeakMap();
var INSTANCE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
var DERIVED_NAME = /^@[\x21-\x7e]+$/;
var composedBy = /* @__PURE__ */ new WeakMap();
var LifecycleCapability = class {
  static {
    __name(this, "LifecycleCapability");
  }
  constructor(kind, instanceName) {
    this.claims = "selective";
    if (kind.trim() === "") throw new Error("Lifecycle capability IDs must be non-empty");
    if (instanceName !== void 0 && !INSTANCE_NAME.test(instanceName) && !DERIVED_NAME.test(instanceName)) throw new Error(`${JSON.stringify(instanceName)} is not a valid instance name: use a lowercase letter, then up to 31 lowercase letters, digits or hyphens.`);
    this.kind = kind;
    this.instanceName = instanceName;
    this.capabilityId = instanceName === void 0 ? kind : `${kind}/${instanceName}`;
  }
  /**
  * @internal The name to give a capability this one composes: derived
  * from this instance's id, so it can never equal a name an app chose.
  */
  get composedName() {
    return `@${this.capabilityId}`;
  }
  /**
  * @internal Declare a capability this one builds on. `Lifecycle.use()`
  * installs it (and what it composes) before this one. Returns it.
  */
  compose(capability) {
    const name = capability.instanceName;
    if (name?.startsWith("@") && name !== this.composedName) throw new Error(`${JSON.stringify(name)} is not this composer's name to give: use composedName`);
    const list = composedBy.get(this) ?? [];
    list.push(capability);
    composedBy.set(this, list);
    return capability;
  }
  /**
  * This instance's storage names. Resolve them once (in the constructor)
  * and build statement text from them once.
  *
  * @internal
  */
  get store() {
    return capabilityStore(this.capabilityId, this.instanceName);
  }
  /** Default startup hook; capabilities override when they own startup work. */
  onStart(_context) {
  }
  /** Standard services when installed, or undefined in isolated unit tests. */
  get lifecycleServices() {
    return installedServices.get(this);
  }
  /** Standard services supplied when Lifecycle installs this capability. */
  get lifecycle() {
    const services = this.lifecycleServices;
    if (!services) throw new Error(`${this.constructor.name} must be installed with Lifecycle.use() before use`);
    return services;
  }
};
function bindLifecycleCapability(capability, services) {
  installedServices.set(capability, services);
}
__name(bindLifecycleCapability, "bindLifecycleCapability");
function capabilityStore(capabilityId, instanceName) {
  if (instanceName === void 0) return {
    table: /* @__PURE__ */ __name((name) => `cf_agents_${name}`, "table"),
    index: /* @__PURE__ */ __name((name) => `idx_cf_agents_${name}`, "index"),
    key: /* @__PURE__ */ __name((name) => `cf_agents:${name}`, "key")
  };
  const suffix = instanceSuffix(instanceName);
  return {
    table: /* @__PURE__ */ __name((name) => `cf_agents_${name}${suffix}`, "table"),
    index: /* @__PURE__ */ __name((name) => `idx_cf_agents_${name}${suffix}`, "index"),
    key: /* @__PURE__ */ __name((name) => `cf_agents:${capabilityId}:${name}`, "key")
  };
}
__name(capabilityStore, "capabilityStore");
function instanceSuffix(instanceName) {
  if (!instanceName.startsWith("@")) return `__n_${instanceName.replace(/-/g, "_")}`;
  return `__c_${instanceName.slice(1).replace(/[^a-z0-9]/g, (char) => `_${char.charCodeAt(0).toString(16).padStart(2, "0")}`)}`;
}
__name(instanceSuffix, "instanceSuffix");
function checkDerivedName(capability, composed) {
  const name = capability.instanceName;
  if (name?.startsWith("@") && !composed) throw new Error(`${JSON.stringify(name)} is not a valid instance name: names starting with "@" are given by a composer. Use a lowercase letter, then up to 31 lowercase letters, digits or hyphens.`);
}
__name(checkDerivedName, "checkDerivedName");
function capabilityInstallOrder(capability) {
  const order = [];
  for (const composed of composedBy.get(capability) ?? []) order.push(...capabilityInstallOrder(composed));
  order.push(capability);
  return order;
}
__name(capabilityInstallOrder, "capabilityInstallOrder");
function lifecycleCapabilityId(capability) {
  return capability instanceof LifecycleCapability ? capability.capabilityId : void 0;
}
__name(lifecycleCapabilityId, "lifecycleCapabilityId");

// node_modules/agents/dist/classPrivateFieldSet2-DwGJfC3w.js
function _checkPrivateRedeclaration(e, t) {
  if (t.has(e)) throw new TypeError("Cannot initialize the same private elements twice on an object");
}
__name(_checkPrivateRedeclaration, "_checkPrivateRedeclaration");
function _classPrivateFieldInitSpec(e, t, a) {
  _checkPrivateRedeclaration(e, t), t.set(e, a);
}
__name(_classPrivateFieldInitSpec, "_classPrivateFieldInitSpec");
function _assertClassBrand(e, t, n) {
  if ("function" == typeof e ? e === t : e.has(t)) return arguments.length < 3 ? t : n;
  throw new TypeError("Private element is not present on this object");
}
__name(_assertClassBrand, "_assertClassBrand");
function _classPrivateFieldGet2(s, a) {
  return s.get(_assertClassBrand(s, a));
}
__name(_classPrivateFieldGet2, "_classPrivateFieldGet2");
function _classPrivateFieldSet2(s, a, r) {
  return s.set(_assertClassBrand(s, a), r), r;
}
__name(_classPrivateFieldSet2, "_classPrivateFieldSet2");

// node_modules/agents/dist/classPrivateMethodInitSpec-n5wLuSUI.js
function _classPrivateMethodInitSpec(e, a) {
  _checkPrivateRedeclaration(e, a), a.add(e);
}
__name(_classPrivateMethodInitSpec, "_classPrivateMethodInitSpec");

// node_modules/agents/dist/retries.js
function resolveRetryConfig(retry, defaults) {
  return {
    maxAttempts: retry?.maxAttempts ?? defaults.maxAttempts,
    baseDelayMs: retry?.baseDelayMs ?? defaults.baseDelayMs,
    maxDelayMs: retry?.maxDelayMs ?? defaults.maxDelayMs
  };
}
__name(resolveRetryConfig, "resolveRetryConfig");
function validateRetryOptions(options, defaults) {
  if (options.maxAttempts !== void 0) {
    if (!Number.isFinite(options.maxAttempts) || options.maxAttempts < 1) throw new Error("retry.maxAttempts must be >= 1");
    if (!Number.isInteger(options.maxAttempts)) throw new Error("retry.maxAttempts must be an integer");
  }
  if (options.baseDelayMs !== void 0) {
    if (!Number.isFinite(options.baseDelayMs) || options.baseDelayMs <= 0) throw new Error("retry.baseDelayMs must be > 0");
  }
  if (options.maxDelayMs !== void 0) {
    if (!Number.isFinite(options.maxDelayMs) || options.maxDelayMs <= 0) throw new Error("retry.maxDelayMs must be > 0");
  }
  const resolvedBase = options.baseDelayMs ?? defaults?.baseDelayMs;
  const resolvedMax = options.maxDelayMs ?? defaults?.maxDelayMs;
  if (resolvedBase !== void 0 && resolvedMax !== void 0 && resolvedBase > resolvedMax) throw new Error("retry.baseDelayMs must be <= retry.maxDelayMs");
}
__name(validateRetryOptions, "validateRetryOptions");
function backoffDelay(attempt, { baseMs, maxMs = Number.POSITIVE_INFINITY, jitter = "equal" }) {
  const exponent = Math.min(Math.max(attempt - 1, 0), 52);
  const delay = Math.min(baseMs * 2 ** exponent, maxMs);
  if (jitter === false) return delay;
  const floor = jitter === "equal" ? delay / 2 : 0;
  return Math.floor(floor + Math.random() * (delay - floor));
}
__name(backoffDelay, "backoffDelay");
async function tryN(n, fn, options) {
  if (!Number.isFinite(n) || n < 1) throw new Error("retry.maxAttempts must be >= 1");
  n = Math.floor(n);
  const rawBase = options?.baseDelayMs ?? 100;
  const rawMax = options?.maxDelayMs ?? 3e3;
  if (!Number.isFinite(rawBase) || rawBase <= 0) throw new Error("retry.baseDelayMs must be > 0");
  if (!Number.isFinite(rawMax) || rawMax <= 0) throw new Error("retry.maxDelayMs must be > 0");
  const baseDelayMs = Math.floor(rawBase);
  const maxDelayMs = Math.floor(rawMax);
  if (baseDelayMs > maxDelayMs) throw new Error("retry.baseDelayMs must be <= retry.maxDelayMs");
  let attempt = 1;
  while (true) try {
    return await fn(attempt);
  } catch (err) {
    const nextAttempt = attempt + 1;
    if (nextAttempt > n || options?.shouldRetry && !options.shouldRetry(err, nextAttempt)) throw err;
    const delay = backoffDelay(attempt + 1, {
      baseMs: baseDelayMs,
      maxMs: maxDelayMs,
      jitter: "full"
    });
    await new Promise((resolve) => setTimeout(resolve, delay));
    attempt = nextAttempt;
  }
}
__name(tryN, "tryN");
function isErrorRetryable(err) {
  if (typeof err !== "object" || err === null) return false;
  const msg = String(err);
  const typed = err;
  return Boolean(typed.retryable) && !typed.overloaded && !msg.includes("Durable Object is overloaded");
}
__name(isErrorRetryable, "isErrorRetryable");
var SUPERSEDED_ISOLATE_PATTERN = /reset because its code was updated|this script has been upgraded/i;
var CONNECTION_LOST_PATTERN = /network connection lost/i;
var STORAGE_RESET_PATTERN = /Internal error in Durable Object storage caused object to be reset/i;
var MEMORY_LIMIT_RESET_PATTERN = /exceeded its memory limit/i;
function errorMessageOf(error) {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}
__name(errorMessageOf, "errorMessageOf");
function* selfAndCauses(error) {
  let current = error;
  for (let depth = 0; depth < 8 && current != null; depth++) {
    yield current;
    current = typeof current === "object" ? current.cause : void 0;
  }
}
__name(selfAndCauses, "selfAndCauses");
function isDurableObjectCodeUpdateReset(error) {
  for (const e of selfAndCauses(error)) if (SUPERSEDED_ISOLATE_PATTERN.test(errorMessageOf(e))) return true;
  return false;
}
__name(isDurableObjectCodeUpdateReset, "isDurableObjectCodeUpdateReset");
function isDurableObjectStorageReset(error) {
  for (const e of selfAndCauses(error)) if (STORAGE_RESET_PATTERN.test(errorMessageOf(e))) return true;
  return false;
}
__name(isDurableObjectStorageReset, "isDurableObjectStorageReset");
function isDurableObjectResetError(error) {
  return isDurableObjectCodeUpdateReset(error) || isDurableObjectStorageReset(error);
}
__name(isDurableObjectResetError, "isDurableObjectResetError");
function isDurableObjectMemoryLimitReset(error) {
  for (const e of selfAndCauses(error)) if (MEMORY_LIMIT_RESET_PATTERN.test(errorMessageOf(e))) return true;
  return false;
}
__name(isDurableObjectMemoryLimitReset, "isDurableObjectMemoryLimitReset");
function isPlatformFailure(error) {
  return isPlatformTransientError(error) || isDurableObjectMemoryLimitReset(error);
}
__name(isPlatformFailure, "isPlatformFailure");
function isPlatformTransientError(error) {
  for (const e of selfAndCauses(error)) {
    const message = errorMessageOf(e);
    if (SUPERSEDED_ISOLATE_PATTERN.test(message)) return true;
    if (CONNECTION_LOST_PATTERN.test(message)) return true;
    if (STORAGE_RESET_PATTERN.test(message)) return true;
    if (isErrorRetryable(e)) return true;
  }
  return false;
}
__name(isPlatformTransientError, "isPlatformTransientError");

// node_modules/agents/dist/schema-DfOa_4b1.js
var SCHEMA_VERSIONS_KEY = "cf_agents:schema_versions";
function hasTable(sql, name) {
  try {
    sql.exec(`SELECT 1 FROM [${name}] LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}
__name(hasTable, "hasTable");
function hasColumn(sql, table, column) {
  try {
    sql.exec(`SELECT [${column}] FROM [${table}] LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}
__name(hasColumn, "hasColumn");
var _storage = /* @__PURE__ */ new WeakMap();
var _versions = /* @__PURE__ */ new WeakMap();
var _dirty = /* @__PURE__ */ new WeakMap();
var _folded = /* @__PURE__ */ new WeakMap();
var _SchemaVersions_brand = /* @__PURE__ */ new WeakSet();
var SchemaVersions = class {
  static {
    __name(this, "SchemaVersions");
  }
  constructor(storage) {
    _classPrivateMethodInitSpec(this, _SchemaVersions_brand);
    _classPrivateFieldInitSpec(this, _storage, void 0);
    _classPrivateFieldInitSpec(this, _versions, void 0);
    _classPrivateFieldInitSpec(this, _dirty, false);
    _classPrivateFieldInitSpec(this, _folded, /* @__PURE__ */ new Map());
    _classPrivateFieldSet2(_storage, this, storage);
  }
  /** Drop capability `id`'s version, so its steps run again from 0. */
  forget(id) {
    delete _assertClassBrand(_SchemaVersions_brand, this, _record).call(this)[id];
    _classPrivateFieldSet2(_dirty, this, true);
    this.flush();
  }
  /** Write the record if anything moved. Returns true when it wrote. */
  flush() {
    if (!_classPrivateFieldGet2(_dirty, this)) return false;
    _classPrivateFieldGet2(_storage, this).kv.put(SCHEMA_VERSIONS_KEY, _assertClassBrand(_SchemaVersions_brand, this, _record).call(this));
    for (const [id, key] of _classPrivateFieldGet2(_folded, this)) {
      if (_assertClassBrand(_SchemaVersions_brand, this, _record).call(this)[id] === void 0) continue;
      _classPrivateFieldGet2(_storage, this).kv.delete(key);
      _classPrivateFieldGet2(_folded, this).delete(id);
    }
    _classPrivateFieldSet2(_dirty, this, false);
    return true;
  }
  /**
  * The handle for capability `id`. During startup the record is read once
  * and written by the Lifecycle at the end; otherwise each migration reads
  * it from storage and writes it at once.
  */
  forCapability(id, inStartup) {
    const afterChange = /* @__PURE__ */ __name(() => {
      if (!inStartup()) this.flush();
    }, "afterChange");
    const begin = /* @__PURE__ */ __name(() => {
      if (!inStartup()) _assertClassBrand(_SchemaVersions_brand, this, _reread).call(this);
    }, "begin");
    const missing = /* @__PURE__ */ __name((schema, current) => {
      const steps = [];
      for (let next = current + 1; next <= schema.version; next++) {
        const step = schema.steps[next];
        if (step) steps.push(step);
      }
      return steps;
    }, "missing");
    return Object.freeze({
      migrateSync: /* @__PURE__ */ __name((schema) => {
        begin();
        const current = _assertClassBrand(_SchemaVersions_brand, this, _current).call(this, id, schema);
        if (current < schema.version) {
          const steps = missing(schema, current);
          _classPrivateFieldGet2(_storage, this).transactionSync(() => {
            for (const step of steps) step();
          });
          _assertClassBrand(_SchemaVersions_brand, this, _set).call(this, id, schema.version);
        }
        afterChange();
        return current;
      }, "migrateSync"),
      migrate: /* @__PURE__ */ __name(async (schema) => {
        begin();
        const current = _assertClassBrand(_SchemaVersions_brand, this, _current).call(this, id, schema);
        if (current < schema.version) {
          for (const step of missing(schema, current)) await step();
          _assertClassBrand(_SchemaVersions_brand, this, _set).call(this, id, schema.version);
        }
        afterChange();
        return current;
      }, "migrate")
    });
  }
};
function _record() {
  _classPrivateFieldGet2(_versions, this) ?? _classPrivateFieldSet2(_versions, this, Object.assign(/* @__PURE__ */ Object.create(null), _classPrivateFieldGet2(_storage, this).kv.get("cf_agents:schema_versions")));
  return _classPrivateFieldGet2(_versions, this);
}
__name(_record, "_record");
function _reread() {
  _classPrivateFieldSet2(_versions, this, void 0);
  _classPrivateFieldSet2(_dirty, this, false);
}
__name(_reread, "_reread");
function _current(id, schema) {
  const record = _assertClassBrand(_SchemaVersions_brand, this, _record).call(this);
  const known = record[id];
  if (known !== void 0) return known;
  const { legacyKey } = schema;
  const legacy = legacyKey === void 0 ? void 0 : _classPrivateFieldGet2(_storage, this).kv.get(legacyKey);
  if (legacy !== void 0 && legacyKey !== void 0 && !schema.keepLegacyKey?.()) _classPrivateFieldGet2(_folded, this).set(id, legacyKey);
  const version = legacy ?? schema.legacyVersion?.();
  if (version === void 0) return 0;
  record[id] = version;
  _classPrivateFieldSet2(_dirty, this, true);
  return version;
}
__name(_current, "_current");
function _set(id, version) {
  _assertClassBrand(_SchemaVersions_brand, this, _record).call(this)[id] = version;
  _classPrivateFieldSet2(_dirty, this, true);
}
__name(_set, "_set");
var schemaHandles = /* @__PURE__ */ new WeakMap();
function registerSchemaHandles(services, forId) {
  schemaHandles.set(services, forId);
}
__name(registerSchemaHandles, "registerSchemaHandles");

// node_modules/agents/dist/facet-wake-BARB3poi.js
var facetWakeArmers = /* @__PURE__ */ new WeakMap();
function registerFacetWakeArmer(target, arm) {
  facetWakeArmers.set(target, arm);
}
__name(registerFacetWakeArmer, "registerFacetWakeArmer");
function armFacetWake(lifecycle, address, time) {
  return facetWakeArmers.get(lifecycle)?.(address, time) ?? Promise.resolve();
}
__name(armFacetWake, "armFacetWake");

// node_modules/agents/dist/diagnostics-BzvaX2UT.js
import { channel } from "node:diagnostics_channel";
var channels = {
  state: channel("agents:state"),
  rpc: channel("agents:rpc"),
  message: channel("agents:message"),
  chat: channel("agents:chat"),
  transcript: channel("agents:transcript"),
  fiber: channel("agents:fiber"),
  task: channel("agents:task"),
  stream: channel("agents:stream"),
  agentTool: channel("agents:agent_tool"),
  schedule: channel("agents:schedule"),
  lifecycle: channel("agents:lifecycle"),
  workflow: channel("agents:workflow"),
  mcp: channel("agents:mcp"),
  email: channel("agents:email"),
  channel: channel("agents:channel")
};
function getChannel(type) {
  if (type.startsWith("mcp:")) return channels.mcp;
  if (type.startsWith("workflow:")) return channels.workflow;
  if (type.startsWith("fiber:")) return channels.fiber;
  if (type.startsWith("task:")) return channels.task;
  if (type.startsWith("stream:")) return channels.stream;
  if (type.startsWith("transcript:") || type.startsWith("chat:transcript:")) return channels.transcript;
  if (type.startsWith("chat:")) return channels.chat;
  if (type.startsWith("agent_tool:")) return channels.agentTool;
  if (type.startsWith("schedule:") || type.startsWith("queue:")) return channels.schedule;
  if (type.startsWith("message:") || type.startsWith("tool:") || type.startsWith("submission:") || type.startsWith("action:")) return channels.message;
  if (type === "rpc" || type.startsWith("rpc:")) return channels.rpc;
  if (type.startsWith("state:")) return channels.state;
  if (type.startsWith("email:")) return channels.email;
  if (type.startsWith("channel:") || type.startsWith("notice:")) return channels.channel;
  return channels.lifecycle;
}
__name(getChannel, "getChannel");
function publishDiagnosticsEvent(event) {
  getChannel(event.type).publish(event);
}
__name(publishDiagnosticsEvent, "publishDiagnosticsEvent");

// node_modules/agents/dist/platform-limits-Db7dR969.js
var SQLITE_ROW_BYTES = 8e6;
var ROW_VALUE_BYTES = SQLITE_ROW_BYTES - 1e5;
var REPLAY_ITEM_BYTES = 19e5;
var REPLAY_CHUNK_BYTES = REPLAY_ITEM_BYTES - 1e5;
var WEBSOCKET_MESSAGE_BYTES = 32 * 1024 * 1024 - 1024;
var REPLAY_PAGE_BYTES = Math.floor(WEBSOCKET_MESSAGE_BYTES / 2);
var ROW_PIECE_UNITS = Math.floor((SQLITE_ROW_BYTES - 5e5) / 3);

// node_modules/agents/dist/sql-error.js
function sizeHint(message) {
  if (!message.includes("SQLITE_TOOBIG")) return "";
  if (message.includes("string or blob too big")) return `. A row or bound value is larger than this runtime stores: 8 MiB in production, about 2.2 MB in local workerd before 1.20260820 (and in @cloudflare/vitest-pool-workers), 4 MiB before 1.20260930. Upgrade an older local runtime, or keep values under ${SQLITE_ROW_BYTES.toLocaleString("en-US")} bytes per row.`;
  if (message.includes("statement too long")) return ". A SQL statement may be at most 100,000 bytes: bind values with `?` instead of writing them into the query.";
  return "";
}
__name(sizeHint, "sizeHint");
var SqlError = class extends Error {
  static {
    __name(this, "SqlError");
  }
  constructor(query, cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`SQL query failed: ${message}${sizeHint(message)}`, { cause });
    this.name = "SqlError";
    this.query = query;
  }
};

// node_modules/agents/dist/durable-object-lifecycle-C_rPJ07l.js
import { AsyncLocalStorage as AsyncLocalStorage2 } from "node:async_hooks";

// node_modules/nanoid/url-alphabet/index.js
var urlAlphabet = "useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";

// node_modules/nanoid/index.browser.js
var nanoid = /* @__PURE__ */ __name((size = 21) => {
  let id = "";
  let bytes = crypto.getRandomValues(new Uint8Array(size |= 0));
  while (size--) {
    id += urlAlphabet[bytes[size] & 63];
  }
  return id;
}, "nanoid");

// node_modules/agents/dist/durable-object-lifecycle-C_rPJ07l.js
import "cloudflare:workers";
var _resolveCapabilities = /* @__PURE__ */ new WeakMap();
var _capabilities$1 = /* @__PURE__ */ new WeakMap();
var _startPromise = /* @__PURE__ */ new WeakMap();
var _started = /* @__PURE__ */ new WeakMap();
var _CapabilityRunner_brand = /* @__PURE__ */ new WeakSet();
var CapabilityRunner = class {
  static {
    __name(this, "CapabilityRunner");
  }
  /**
  * Create a lifecycle whose capabilities are resolved immediately before the
  * first phase.
  *
  * @param resolveCapabilities - Returns capabilities in their startup order.
  */
  constructor(resolveCapabilities) {
    _classPrivateMethodInitSpec(this, _CapabilityRunner_brand);
    _classPrivateFieldInitSpec(this, _resolveCapabilities, void 0);
    _classPrivateFieldInitSpec(this, _capabilities$1, void 0);
    _classPrivateFieldInitSpec(this, _startPromise, void 0);
    _classPrivateFieldInitSpec(this, _started, false);
    _classPrivateFieldSet2(_resolveCapabilities, this, resolveCapabilities);
  }
  /**
  * Start every capability sequentially.
  *
  * Concurrent callers share one startup attempt. A failed attempt is not
  * cached, allowing the host to retry its complete startup phase.
  *
  * @param context - Properties supplied while resolving the Durable Object.
  */
  async start(context) {
    if (_classPrivateFieldGet2(_started, this)) return;
    const pending = _classPrivateFieldGet2(_startPromise, this);
    if (pending) {
      await pending;
      return;
    }
    const attempt = _assertClassBrand(_CapabilityRunner_brand, this, _runStart).call(this, context);
    _classPrivateFieldSet2(_startPromise, this, attempt);
    try {
      await attempt;
    } catch (error) {
      if (_classPrivateFieldGet2(_startPromise, this) === attempt) _classPrivateFieldSet2(_startPromise, this, void 0);
      throw error;
    }
  }
  /**
  * Offer a request to each capability middleware in registration order.
  *
  * @param context - The request entering the Durable Object.
  * @returns The first capability response, or `undefined` when no
  * capability claimed the request.
  */
  async request(context) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "handle a request");
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) {
      const response = await capability.onRequest?.(context);
      if (response !== void 0) return response;
    }
  }
  /**
  * Offer a WebSocket upgrade to each capability in declaration order.
  *
  * @param context - The upgrade request entering the Durable Object.
  * @returns The first capability response, or `undefined` when unclaimed.
  */
  async webSocketUpgrade(context) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "handle a WebSocket upgrade");
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) {
      const response = await capability.onWebSocketUpgrade?.(context);
      if (response !== void 0) return response;
    }
  }
  /**
  * Offer a platform `webSocketMessage` wake to each capability in
  * declaration order.
  *
  * @returns Whether a capability consumed the event.
  */
  async webSocketMessage(ws, message) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "handle a WebSocket message");
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) if (await capability.onWebSocketMessage?.(ws, message) === true) return true;
    return false;
  }
  /** Offer a platform `webSocketClose` wake to each capability. */
  async webSocketClose(ws, code, reason, wasClean) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "handle a WebSocket close");
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) if (await capability.onWebSocketClose?.(ws, code, reason, wasClean) === true) return true;
    return false;
  }
  /** Offer a platform `webSocketError` wake to each capability. */
  async webSocketError(ws, error) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "handle a WebSocket error");
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) if (await capability.onWebSocketError?.(ws, error) === true) return true;
    return false;
  }
  /** Find one installed capability by its stable id. */
  async findById(capabilityId) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "dispatch capability work");
    return _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this).find((candidate) => lifecycleCapabilityId(candidate) === capabilityId);
  }
  /** Route one message to an installed named capability. */
  async route(capabilityId, context) {
    await _assertClassBrand(_CapabilityRunner_brand, this, _ensureReady).call(this, "route a capability message");
    const capability = _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this).find((candidate) => lifecycleCapabilityId(candidate) === capabilityId);
    if (!capability?.onRoute) throw new Error(`Lifecycle capability ${JSON.stringify(capabilityId)} cannot receive routed messages`);
    return capability.onRoute(context);
  }
  /**
  * Offer a memory-limit strike to every capability, best-effort.
  *
  * Deliberately not gated on startup: a strike can land while startup
  * itself is the work that exceeded the memory limit, and the breaker's
  * policy must still reach capabilities. One capability's failure does not
  * stop the next — the isolate is about to reset either way.
  */
  async memoryLimit(context) {
    for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) try {
      await capability.onMemoryLimit?.(context);
    } catch (error) {
      console.error("Lifecycle capability memory-limit policy failed", error);
    }
  }
  /** Dispose installed capabilities in reverse registration order. */
  async dispose() {
    for (const capability of [..._assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)].reverse()) try {
      await capability.dispose?.();
    } catch (error) {
      console.error("Lifecycle capability disposal failed", error);
    }
  }
};
async function _runStart(context) {
  for (const capability of _assertClassBrand(_CapabilityRunner_brand, this, _getCapabilities).call(this)) await capability.onStart?.(context);
  _classPrivateFieldSet2(_started, this, true);
}
__name(_runStart, "_runStart");
async function _ensureReady(operation) {
  const pending = _classPrivateFieldGet2(_startPromise, this);
  if (pending) await pending;
  if (!_classPrivateFieldGet2(_started, this)) throw new Error(`Cannot ${operation} before the Durable Object lifecycle has started`);
}
__name(_ensureReady, "_ensureReady");
function _getCapabilities() {
  if (!_classPrivateFieldGet2(_capabilities$1, this)) _classPrivateFieldSet2(_capabilities$1, this, Object.freeze([..._classPrivateFieldGet2(_resolveCapabilities, this).call(this)]));
  return _classPrivateFieldGet2(_capabilities$1, this);
}
__name(_getCapabilities, "_getCapabilities");
function abortWithoutAlarmRetry(ctx, reason) {
  ctx.abort(reason, { retryAlarm: false });
}
__name(abortWithoutAlarmRetry, "abortWithoutAlarmRetry");
var HOST_JOB_CAPABILITY = "host";
var DEFAULT_HUNG_TIMEOUT_SECONDS = 30;
function jobFromRow(row) {
  return {
    id: row.id,
    capability: row.capability,
    fn: row.fn,
    time: row.time,
    payload: typeof row.payload === "string" ? JSON.parse(row.payload) : void 0,
    retry: typeof row.retry_options === "string" ? JSON.parse(row.retry_options) : void 0,
    singleflight: row.singleflight === 1,
    exclusive: row.exclusive === 1,
    recoveryLoop: row.recovery_loop === 1,
    createdAt: row.created_at
  };
}
__name(jobFromRow, "jobFromRow");
function hungTimeoutMs(row) {
  return (row.hung_timeout_seconds ?? DEFAULT_HUNG_TIMEOUT_SECONDS) * 1e3;
}
__name(hungTimeoutMs, "hungTimeoutMs");
function isHungRow(row, nowMs) {
  return nowMs - (row.execution_started_at ?? 0) >= hungTimeoutMs(row);
}
__name(isHungRow, "isHungRow");
var _storage2 = /* @__PURE__ */ new WeakMap();
var _tableEnsured = /* @__PURE__ */ new WeakMap();
var _inFlight = /* @__PURE__ */ new WeakMap();
var _schema = /* @__PURE__ */ new WeakMap();
var _JobQueue_brand = /* @__PURE__ */ new WeakSet();
var JobQueue = class {
  static {
    __name(this, "JobQueue");
  }
  /**
  * `schema` is the Lifecycle's handle on the versions record, under which
  * the queue's own columns are recorded; without one (a bare queue in a
  * test), the columns are checked at every first use.
  */
  constructor(storage, schema) {
    _classPrivateMethodInitSpec(this, _JobQueue_brand);
    _classPrivateFieldInitSpec(this, _storage2, void 0);
    _classPrivateFieldInitSpec(this, _tableEnsured, false);
    _classPrivateFieldInitSpec(this, _inFlight, /* @__PURE__ */ new Map());
    _classPrivateFieldInitSpec(this, _schema, void 0);
    _classPrivateFieldSet2(_storage2, this, storage);
    _classPrivateFieldSet2(_schema, this, schema);
  }
  /**
  * Whether the queue holds any job. Reads without creating the table, so
  * an object that never pushed a job gets no schema write from asking.
  */
  hasJobs() {
    if (!_classPrivateFieldGet2(_tableEnsured, this) && !hasTable(_classPrivateFieldGet2(_storage2, this).sql, "cf_agents_jobs")) return false;
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT 1 FROM cf_agents_jobs LIMIT 1").length > 0;
  }
  /**
  * Claim a due job for one dispatch: mark it running and record its
  * revision. A takeover of a hung job first invalidates the dispatches
  * still holding it. Release the claim when the dispatch ends.
  */
  claim(id, nowMs, takeover = false) {
    let entry = _classPrivateFieldGet2(_inFlight, this).get(id);
    if (!entry) {
      entry = {
        revision: 0,
        dispatches: 0
      };
      _classPrivateFieldGet2(_inFlight, this).set(id, entry);
    } else if (takeover) entry.revision += 1;
    entry.dispatches += 1;
    this.markRunning(id, nowMs);
    return {
      id,
      entry,
      revision: entry.revision
    };
  }
  /** End one dispatch's claim. */
  release(claim) {
    claim.entry.dispatches -= 1;
    if (claim.entry.dispatches === 0 && _classPrivateFieldGet2(_inFlight, this).get(claim.id) === claim.entry) _classPrivateFieldGet2(_inFlight, this).delete(claim.id);
  }
  /**
  * Whether the job still exists as the dispatch claimed it: no cancel,
  * push, reschedule, breaker retime or hung takeover touched it since.
  */
  isCurrent(claim) {
    return _classPrivateFieldGet2(_inFlight, this).get(claim.id) === claim.entry && claim.entry.revision === claim.revision && _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT id FROM cf_agents_jobs WHERE id = ?", claim.id).length > 0;
  }
  push(capability, options) {
    if (!Number.isFinite(options.time) || options.time < 0) throw new Error(`Invalid job time: ${String(options.time)}`);
    if (typeof options.fn !== "string" || options.fn.trim() === "") throw new Error("Jobs require a non-empty fn");
    const id = options.id ?? nanoid(9);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `INSERT INTO cf_agents_jobs
        (id, capability, fn, time, payload, retry_options, singleflight,
         hung_timeout_seconds, exclusive, recovery_loop, running,
         execution_started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         fn = excluded.fn,
         time = excluded.time,
         payload = excluded.payload,
         retry_options = excluded.retry_options,
         singleflight = excluded.singleflight,
         hung_timeout_seconds = excluded.hung_timeout_seconds,
         exclusive = excluded.exclusive,
         recovery_loop = excluded.recovery_loop,
         running = 0,
         execution_started_at = NULL,
         attempts = 0,
         held_since = NULL
       WHERE cf_agents_jobs.capability = excluded.capability`, id, capability, options.fn, Math.floor(options.time), options.payload === void 0 ? null : JSON.stringify(options.payload), options.retry ? JSON.stringify(options.retry) : null, options.singleflight ? 1 : 0, options.hungTimeoutSeconds ?? null, options.exclusive ? 1 : 0, options.recoveryLoop ? 1 : 0);
    const job = this.get(capability, id);
    if (job) _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    if (!job) {
      const owner = _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT capability FROM cf_agents_jobs WHERE id = ?", id)[0]?.capability;
      throw new Error(owner !== void 0 ? `Job id ${JSON.stringify(id)} already belongs to ${JSON.stringify(owner)}; job ids are scoped to their owner` : `Failed to persist job ${id}`);
    }
    return job;
  }
  cancel(capability, id) {
    if (_assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT id FROM cf_agents_jobs WHERE id = ? AND capability = ?", id, capability).length === 0) return false;
    _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "DELETE FROM cf_agents_jobs WHERE id = ? AND capability = ?", id, capability);
    return true;
  }
  reschedule(capability, id, time) {
    if (!Number.isFinite(time) || time < 0) throw new Error(`Invalid job time: ${String(time)}`);
    if (_assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT id FROM cf_agents_jobs WHERE id = ? AND capability = ?", id, capability).length === 0) return false;
    _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
       SET time = ?, running = 0, execution_started_at = NULL, attempts = 0,
           held_since = NULL
       WHERE id = ? AND capability = ?`, Math.floor(time), id, capability);
    return true;
  }
  get(capability, id) {
    const rows = _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT * FROM cf_agents_jobs WHERE id = ? AND capability = ?", id, capability);
    return rows[0] ? jobFromRow(rows[0]) : void 0;
  }
  list(capability) {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT * FROM cf_agents_jobs WHERE capability = ? ORDER BY time ASC", capability).map(jobFromRow);
  }
  /** Raw due rows at `nowMs`, ordered by due time. */
  due(nowMs) {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT * FROM cf_agents_jobs WHERE time <= ? ORDER BY time ASC", Math.floor(nowMs));
  }
  /** One job's current row when it still exists and is still due. */
  dueRow(id, nowMs) {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT * FROM cf_agents_jobs WHERE id = ? AND time <= ?", id, Math.floor(nowMs))[0];
  }
  /**
  * Mark a claimed job running and count the attempt it starts, in the one
  * write a claim already made, so counting attempts costs no extra row.
  */
  markRunning(id, nowMs) {
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
       SET running = 1, execution_started_at = ?, attempts = attempts + 1
       WHERE id = ?`, Math.floor(nowMs), id);
  }
  clearRunning(id) {
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
       SET running = 0, execution_started_at = NULL
       WHERE id = ?`, id);
  }
  /**
  * Record that one dispatch attempt is starting. Written before `onJob`
  * runs, so an attempt that kills its isolate is still counted.
  */
  setAttempts(id, attempts) {
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "UPDATE cf_agents_jobs SET attempts = ? WHERE id = ?", attempts, id);
  }
  /**
  * Move the due time of a job this dispatch holds, without touching its
  * running marker or revision: the dispatch's own outcome still applies.
  */
  setTime(id, time) {
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "UPDATE cf_agents_jobs SET time = ? WHERE id = ?", Math.floor(time), id);
  }
  /**
  * Record that a transient platform failure held this job back, keeping
  * the time of the first hold in an unbroken run of them.
  * @returns When the run of holds began.
  */
  markHeld(id, nowMs) {
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs SET held_since = coalesce(held_since, ?)
       WHERE id = ?`, Math.floor(nowMs), id);
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT held_since FROM cf_agents_jobs WHERE id = ?", id)[0]?.held_since ?? Math.floor(nowMs);
  }
  /** One job's row, whoever owns it. */
  row(id) {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT * FROM cf_agents_jobs WHERE id = ?", id)[0];
  }
  delete(id) {
    _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "DELETE FROM cf_agents_jobs WHERE id = ?", id);
  }
  /**
  * Unguarded retime for the alarm memory-limit breaker's backoff, which
  * must land regardless of any dispatch: it is protecting the object. It
  * bumps the revision, so no dispatch's drive result overrides it.
  */
  retime(id, time) {
    _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
       SET time = ?, running = 0, execution_started_at = NULL
       WHERE id = ?`, Math.floor(time), id);
  }
  /**
  * Back off every pending recovery-loop job that would fire before the
  * breaker's backoff time (#1825), so a doomed loop's sibling rows cannot
  * re-trigger it on the next wake. Unguarded like {@link retime}: the
  * breaker's backoff must land regardless of any dispatch.
  */
  delayRecoveryLoopJobs(time, except = []) {
    const keep = JSON.stringify(except);
    for (const { id } of _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `SELECT id FROM cf_agents_jobs WHERE recovery_loop = 1 AND time <= ?
         AND capability NOT IN (SELECT value FROM json_each(?))`, Math.floor(time), keep)) _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
       SET time = ?, running = 0, execution_started_at = NULL
       WHERE recovery_loop = 1 AND time <= ?
         AND capability NOT IN (SELECT value FROM json_each(?))`, Math.floor(time), Math.floor(time), keep);
  }
  /**
  * Read every recovery-loop job before breaker sealing. The memory-limit
  * policy phase uses this snapshot after the rows are purged so routed owners
  * can terminalize their own durable recovery state.
  */
  /** The owners of recovery-loop jobs, each once; no payload is read. */
  recoveryLoopOwners() {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "SELECT DISTINCT capability FROM cf_agents_jobs WHERE recovery_loop = 1").map((row) => row.capability);
  }
  recoveryLoopJobs(except = []) {
    return _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `SELECT * FROM cf_agents_jobs WHERE recovery_loop = 1
         AND capability NOT IN (SELECT value FROM json_each(?))
       ORDER BY time ASC`, JSON.stringify(except)).map(jobFromRow);
  }
  /**
  * Purge every recovery-loop job when the breaker seals at its strike
  * budget (#1825). Unrelated jobs are untouched.
  */
  purgeRecoveryLoopJobs(except = []) {
    const keep = JSON.stringify(except);
    for (const { id } of _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `SELECT id FROM cf_agents_jobs WHERE recovery_loop = 1
         AND capability NOT IN (SELECT value FROM json_each(?))`, keep)) _assertClassBrand(_JobQueue_brand, this, _revise).call(this, id);
    _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `DELETE FROM cf_agents_jobs WHERE recovery_loop = 1
         AND capability NOT IN (SELECT value FROM json_each(?))`, keep);
  }
  /**
  * Apply one drive result, guarded on the revision the dispatch claimed
  * the job at. A cancel, same-id push or reschedule made meanwhile bumped
  * it: newer durable intent exists, so the outcome quietly defers to it
  * instead of deleting or retiming the fresher job. Another dispatch of
  * the same unchanged job (overlapping alarms) does not bump it, so either
  * dispatch's result applies.
  */
  applyOutcome(claim, outcome) {
    if (!this.isCurrent(claim)) return;
    const { id } = claim;
    if (outcome === void 0) {
      _assertClassBrand(_JobQueue_brand, this, _sql).call(this, "DELETE FROM cf_agents_jobs WHERE id = ?", id);
      return;
    }
    if (outcome === "yield") {
      _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
         SET time = MIN(time, ?), running = 0, execution_started_at = NULL,
             attempts = 0, held_since = NULL
         WHERE id = ?`, Math.floor(Date.now()), id);
      return;
    }
    if (typeof outcome === "object" && Number.isFinite(outcome.rescheduleAt) && outcome.rescheduleAt >= 0) {
      _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `UPDATE cf_agents_jobs
         SET time = ?, running = 0, execution_started_at = NULL, attempts = 0,
             held_since = NULL
         WHERE id = ?`, Math.floor(outcome.rescheduleAt), id);
      return;
    }
    throw new Error(`Invalid job outcome for ${id}`);
  }
  /**
  * The next physical alarm time derived from queue state, or `null` when
  * the queue holds nothing to wake for.
  *
  * Exclusive jobs suppress ordinary candidates, except those of an owner
  * the driver holds because it is not installed (`hold.ownerless`): such a
  * job cannot run, so it wakes like an ordinary one. An ordinary candidate is
  * the earliest ready job clamped to the future (overdue rows survive
  * restarts and must re-fire immediately), merged with the earliest
  * hung-timeout recheck for in-flight single-flight jobs.
  */
  nextAlarmTime(nowMs, hold) {
    const held = hold?.holds.length ? JSON.stringify(hold.holds) : null;
    const owners = held === null ? "" : " AND capability NOT IN (SELECT json_extract(value, '$[0]') FROM json_each(?))";
    const excludeOwners = held === null ? [] : [held];
    const ownerless = JSON.stringify(hold?.ownerless ?? []);
    const heldWake = /* @__PURE__ */ __name((exclusiveOnly) => held === null ? null : _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `SELECT MIN(max(j.time, json_extract(h.value, '$[1]'))) AS time
             FROM cf_agents_jobs j
             JOIN json_each(?) h ON j.capability = json_extract(h.value, '$[0]')
             ${exclusiveOnly ? "WHERE j.exclusive = 1 AND j.capability NOT IN (SELECT value FROM json_each(?))" : ""}`, held, ...exclusiveOnly ? [ownerless] : [])[0]?.time ?? null, "heldWake");
    const now = Math.floor(nowMs);
    const [row] = _assertClassBrand(_JobQueue_brand, this, _sql).call(this, `WITH ex AS (
         SELECT MIN(time) AS time FROM cf_agents_jobs WHERE exclusive = 1${owners}
       )
       SELECT
         ex.time AS exclusive,
         CASE WHEN ex.time IS NULL THEN (SELECT MIN(time) FROM cf_agents_jobs
           WHERE (singleflight = 0
              OR running = 0
              OR coalesce(execution_started_at, 0) + coalesce(hung_timeout_seconds, ?) * 1000 <= ?)${owners}) END AS ready,
         CASE WHEN ex.time IS NULL THEN (SELECT MIN(coalesce(execution_started_at, 0) + coalesce(hung_timeout_seconds, ?) * 1000)
           FROM cf_agents_jobs
           WHERE singleflight = 1
             AND running = 1
             AND coalesce(execution_started_at, 0) + coalesce(hung_timeout_seconds, ?) * 1000 > ?${owners}) END AS recheck
       FROM ex`, ...excludeOwners, DEFAULT_HUNG_TIMEOUT_SECONDS, now, ...excludeOwners, DEFAULT_HUNG_TIMEOUT_SECONDS, DEFAULT_HUNG_TIMEOUT_SECONDS, now, ...excludeOwners);
    const exclusiveTimes = [row?.exclusive, heldWake(true)].filter((time) => typeof time === "number");
    if (exclusiveTimes.length > 0) return Math.min(...exclusiveTimes);
    let candidate = null;
    const ready = row?.ready;
    if (ready !== null && ready !== void 0) candidate = Math.max(ready, now + 1);
    const recheck = row?.recheck;
    if (recheck !== null && recheck !== void 0) candidate = candidate === null ? recheck : Math.min(candidate, recheck);
    const wake = heldWake(false);
    if (wake !== null) candidate = candidate === null ? wake : Math.min(candidate, wake);
    return candidate;
  }
};
function _sql(query, ...params) {
  _assertClassBrand(_JobQueue_brand, this, _ensureTable).call(this);
  try {
    return [..._classPrivateFieldGet2(_storage2, this).sql.exec(query, ...params)];
  } catch (cause) {
    if (/no such table: cf_agents_jobs/.test(String(cause))) {
      _classPrivateFieldSet2(_tableEnsured, this, false);
      _assertClassBrand(_JobQueue_brand, this, _ensureTable).call(this);
      try {
        return [..._classPrivateFieldGet2(_storage2, this).sql.exec(query, ...params)];
      } catch (retryCause) {
        throw new SqlError(query, retryCause);
      }
    }
    throw new SqlError(query, cause);
  }
}
__name(_sql, "_sql");
function _ensureTable() {
  if (_classPrivateFieldGet2(_tableEnsured, this)) return;
  _classPrivateFieldGet2(_storage2, this).sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        capability TEXT NOT NULL,
        fn TEXT NOT NULL,
        time INTEGER NOT NULL,
        payload TEXT,
        retry_options TEXT,
        singleflight INTEGER NOT NULL DEFAULT 0,
        hung_timeout_seconds INTEGER,
        exclusive INTEGER NOT NULL DEFAULT 0,
        recovery_loop INTEGER NOT NULL DEFAULT 0,
        running INTEGER NOT NULL DEFAULT 0,
        execution_started_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        attempts INTEGER NOT NULL DEFAULT 0,
        held_since INTEGER
      ) WITHOUT ROWID`);
  const addColumns = /* @__PURE__ */ __name(() => {
    const sql = _classPrivateFieldGet2(_storage2, this).sql;
    if (!hasColumn(sql, "cf_agents_jobs", "attempts")) sql.exec("ALTER TABLE cf_agents_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    if (!hasColumn(sql, "cf_agents_jobs", "held_since")) sql.exec("ALTER TABLE cf_agents_jobs ADD COLUMN held_since INTEGER");
  }, "addColumns");
  if (_classPrivateFieldGet2(_schema, this)) _classPrivateFieldGet2(_schema, this).migrateSync({
    version: 1,
    steps: { 1: addColumns }
  });
  else addColumns();
  _classPrivateFieldSet2(_tableEnsured, this, true);
}
__name(_ensureTable, "_ensureTable");
function _revise(id) {
  const entry = _classPrivateFieldGet2(_inFlight, this).get(id);
  if (entry) entry.revision += 1;
}
__name(_revise, "_revise");
var DEFAULT_MAX_ALARM_MEMORY_LIMIT_STRIKES = 3;
var OOM_ALARM_STRIKES_KEY = "cf_agents:oom_alarm_strikes";
var DEFAULT_JOB_RETRY = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 3e3
};
var JOB_BACKLOG_WARNING_THRESHOLD = 10;
var DEADMAN_ALARM_DELAY_MS = 3e4;
var DRIVE_FALLBACK_DELAY_MS = 5e3;
var SUPERSEDED = /* @__PURE__ */ Symbol("superseded");
var MIN_UNREPORTED_ATTEMPTS = 3;
var MAX_HOLD_MS = 15 * 6e4;
var OWNERLESS_RETRY_MS = 6e4;
var MAX_EXHAUSTED_BACKOFF_MS = 60 * 6e4;
function attemptsExhaustedError(row) {
  const error = /* @__PURE__ */ new Error(`Job ${row.id} (${row.capability}/${row.fn}) started ${row.attempts} attempts that never reported back; each ended with its isolate (a reset, or the CPU or wall-time limit)`);
  error.name = "JobAttemptsExhaustedError";
  return error;
}
__name(attemptsExhaustedError, "attemptsExhaustedError");
function suspectsLast(due) {
  const suspects = /* @__PURE__ */ new Set();
  const seen = /* @__PURE__ */ new Set();
  for (const row of due) {
    if (seen.has(row.capability)) continue;
    seen.add(row.capability);
    if ((row.attempts ?? 0) > 0) suspects.add(row.capability);
  }
  if (suspects.size === 0) return due;
  const moved = /* @__PURE__ */ __name((row) => suspects.has(row.capability), "moved");
  return due.filter((row) => !moved(row)).concat(due.filter(moved));
}
__name(suspectsLast, "suspectsLast");
var AttributedPlatformFailure = class {
  static {
    __name(this, "AttributedPlatformFailure");
  }
  constructor(row, cause) {
    this.row = row;
    this.cause = cause;
  }
};
var _claimedThisPass = /* @__PURE__ */ new WeakMap();
var _options = /* @__PURE__ */ new WeakMap();
var _alarmScope = /* @__PURE__ */ new WeakMap();
var _alarmsInFlight = /* @__PURE__ */ new WeakMap();
var _heldOwners = /* @__PURE__ */ new WeakMap();
var _ownerlessOwners = /* @__PURE__ */ new WeakMap();
var _reportedOwnerless = /* @__PURE__ */ new WeakMap();
var _outstandingAlarmWork = /* @__PURE__ */ new WeakMap();
var _outstandingByJob = /* @__PURE__ */ new WeakMap();
var _strike = /* @__PURE__ */ new WeakMap();
var _strikeRecordedThisIsolate = /* @__PURE__ */ new WeakMap();
var _JobDriver_brand = /* @__PURE__ */ new WeakSet();
var JobDriver = class {
  static {
    __name(this, "JobDriver");
  }
  constructor(options) {
    _classPrivateMethodInitSpec(this, _JobDriver_brand);
    _classPrivateFieldInitSpec(this, _claimedThisPass, 0);
    _classPrivateFieldInitSpec(this, _options, void 0);
    _classPrivateFieldInitSpec(this, _alarmScope, new AsyncLocalStorage2());
    _classPrivateFieldInitSpec(this, _alarmsInFlight, 0);
    _classPrivateFieldInitSpec(this, _heldOwners, /* @__PURE__ */ new Map());
    _classPrivateFieldInitSpec(this, _ownerlessOwners, /* @__PURE__ */ new Set());
    _classPrivateFieldInitSpec(this, _reportedOwnerless, /* @__PURE__ */ new Set());
    _classPrivateFieldInitSpec(this, _outstandingAlarmWork, /* @__PURE__ */ new Set());
    _classPrivateFieldInitSpec(this, _outstandingByJob, /* @__PURE__ */ new Map());
    _classPrivateFieldInitSpec(this, _strike, void 0);
    _classPrivateFieldInitSpec(this, _strikeRecordedThisIsolate, false);
    _classPrivateFieldSet2(_options, this, options);
  }
  /**
  * Run one alarm invocation: arm a startup fallback wake, initialize the
  * lifecycle, drive due jobs, run the host's alarm callback, and re-arm the
  * physical alarm from queue state — all inside the alarm memory-limit
  * circuit breaker (#1825). A memory-limit reset that propagates here is
  * intercepted — every other error re-throws unchanged so platform
  * alarm-retry semantics hold — and broken from this outermost frame, where
  * the heavy turn has unwound and small writes can land. Initialization
  * runs inside the breaker because a severe reset can be thrown before any
  * job runs (boot hydration, #1825); left unhandled it would re-throw to
  * the platform, which auto-retries the alarm forever.
  */
  async runAlarm(initialize, runHostAlarm) {
    var _this$alarmsInFlight;
    _classPrivateFieldSet2(_alarmsInFlight, this, (_this$alarmsInFlight = _classPrivateFieldGet2(_alarmsInFlight, this), _this$alarmsInFlight++, _this$alarmsInFlight));
    let clean = false;
    let deferred;
    _classPrivateFieldSet2(_claimedThisPass, this, 0);
    try {
      try {
        await this.armStartupFallback();
        await initialize();
        deferred = await _assertClassBrand(_JobDriver_brand, this, _driveDueJobs).call(this);
        await _classPrivateFieldGet2(_alarmScope, this).run({ executing: void 0 }, runHostAlarm);
        clean = deferred === void 0 && (_classPrivateFieldGet2(_claimedThisPass, this) > 0 || !_classPrivateFieldGet2(_options, this).drivenByRoot());
      } catch (error) {
        const attributed = error instanceof AttributedPlatformFailure;
        const cause = attributed ? error.cause : error;
        if (!isDurableObjectMemoryLimitReset(cause)) throw attributed ? cause : error;
        await _assertClassBrand(_JobDriver_brand, this, _handleMemoryLimitReset).call(this, cause, attributed ? error.row : void 0);
        return;
      }
    } finally {
      var _this$alarmsInFlight3;
      _classPrivateFieldSet2(_alarmsInFlight, this, (_this$alarmsInFlight3 = _classPrivateFieldGet2(_alarmsInFlight, this), _this$alarmsInFlight3--, _this$alarmsInFlight3));
      if (clean) await _assertClassBrand(_JobDriver_brand, this, _clearMemoryLimitStrikesWhenQuiescent).call(this);
    }
    await _classPrivateFieldGet2(_options, this).rearm(this.currentDeferral());
    if (deferred) throw deferred.failure.cause;
  }
  trackAlarmWork(work) {
    const scope = _classPrivateFieldGet2(_alarmScope, this).getStore();
    if (!scope) return false;
    if (_classPrivateFieldGet2(_outstandingAlarmWork, this).has(work)) return true;
    _classPrivateFieldGet2(_outstandingAlarmWork, this).add(work);
    const jobId2 = scope.executing?.id;
    if (jobId2 !== void 0) _classPrivateFieldGet2(_outstandingByJob, this).set(jobId2, (_classPrivateFieldGet2(_outstandingByJob, this).get(jobId2) ?? 0) + 1);
    work.then(() => _assertClassBrand(_JobDriver_brand, this, _settleAlarmWork).call(this, work, void 0, scope.executing), (error) => _assertClassBrand(_JobDriver_brand, this, _settleAlarmWork).call(this, work, error, scope.executing));
    return true;
  }
  /**
  * Arm a startup fallback alarm while the queue holds jobs. An alarm arms
  * one before startup runs: the platform clears the alarm when it fires, so
  * a startup that throws (or an isolate that dies mid-startup) would
  * otherwise leave the queue with no wake but the platform's own few, short
  * retries. Lifecycle arms one again after a failed startup that pushed or
  * re-timed jobs, whose deferred re-arm never ran. The fallback keeps the
  * object woken whether or not the platform's retries run: a failed startup
  * is retried at the fallback time. A clean alarm's final re-arm, or any
  * later queue mutation's, replaces it.
  *
  * The fallback is the queue's own next wake, but never sooner than the
  * deadman delay: an overdue job would otherwise make a failing startup
  * retry in a tight loop.
  */
  async armStartupFallback() {
    if (_classPrivateFieldGet2(_options, this).disabled()) return;
    const nowMs = Date.now();
    const next = _classPrivateFieldGet2(_options, this).queue.nextAlarmTime(nowMs);
    if (next === null) return;
    await _classPrivateFieldGet2(_options, this).armFallback(Math.max(next, nowMs + DEADMAN_ALARM_DELAY_MS));
  }
  /**
  * The owners still held back, each with the end of its hold.
  * Every re-arm uses it, so a push during a hold does not wake the object
  * early for a held owner's overdue job.
  */
  currentDeferral() {
    const now = Date.now();
    for (const [owner, until] of _classPrivateFieldGet2(_heldOwners, this)) if (until <= now) {
      _classPrivateFieldGet2(_heldOwners, this).delete(owner);
      _classPrivateFieldGet2(_ownerlessOwners, this).delete(owner);
    }
    if (_classPrivateFieldGet2(_heldOwners, this).size === 0) return void 0;
    const ownerless = [..._classPrivateFieldGet2(_ownerlessOwners, this)].filter((owner) => _classPrivateFieldGet2(_heldOwners, this).has(owner));
    return {
      holds: [..._classPrivateFieldGet2(_heldOwners, this)],
      ...ownerless.length > 0 && { ownerless }
    };
  }
};
async function _sealCrashedJob(id) {
  const queue = _classPrivateFieldGet2(_options, this).queue;
  const row = queue.row(id);
  if (!row) return;
  try {
    queue.delete(row.id);
  } catch {
    return;
  }
  try {
    await _classPrivateFieldGet2(_options, this).onMemoryLimit({
      sealed: true,
      nextTime: void 0,
      executing: jobFromRow(row),
      purgedRecoveryLoopJobs: void 0
    });
  } catch {
  }
}
__name(_sealCrashedJob, "_sealCrashedJob");
function _attemptSettled(jobId2) {
  try {
    _classPrivateFieldGet2(_options, this).attemptSettled(jobId2);
  } catch {
  }
}
__name(_attemptSettled, "_attemptSettled");
async function _settleAlarmWork(work, error, executing) {
  try {
    if (_classPrivateFieldGet2(_options, this).disabled()) return;
    if (isDurableObjectMemoryLimitReset(error)) {
      await _assertClassBrand(_JobDriver_brand, this, _handleMemoryLimitReset).call(this, error, executing);
      return;
    }
  } finally {
    _classPrivateFieldGet2(_outstandingAlarmWork, this).delete(work);
    const jobId2 = executing?.id;
    if (jobId2 !== void 0) {
      const left = (_classPrivateFieldGet2(_outstandingByJob, this).get(jobId2) ?? 1) - 1;
      if (left > 0) _classPrivateFieldGet2(_outstandingByJob, this).set(jobId2, left);
      else {
        _classPrivateFieldGet2(_outstandingByJob, this).delete(jobId2);
        if (!isIsolateEndingError(error)) _assertClassBrand(_JobDriver_brand, this, _attemptSettled).call(this, jobId2);
      }
    }
  }
  await _assertClassBrand(_JobDriver_brand, this, _clearMemoryLimitStrikesWhenQuiescent).call(this);
}
__name(_settleAlarmWork, "_settleAlarmWork");
async function _clearMemoryLimitStrikesWhenQuiescent() {
  if (_classPrivateFieldGet2(_alarmsInFlight, this) > 0) return;
  if (_classPrivateFieldGet2(_outstandingAlarmWork, this).size > 0) return;
  if (_classPrivateFieldGet2(_strikeRecordedThisIsolate, this)) return;
  _classPrivateFieldSet2(_strike, this, void 0);
  await _assertClassBrand(_JobDriver_brand, this, _clearMemoryLimitStrikes).call(this);
}
__name(_clearMemoryLimitStrikesWhenQuiescent, "_clearMemoryLimitStrikesWhenQuiescent");
async function _driveDueJobs() {
  const nowMs = Date.now();
  const due = suspectsLast(_classPrivateFieldGet2(_options, this).queue.due(nowMs));
  if (due.length === 0) return void 0;
  let deferred;
  _assertClassBrand(_JobDriver_brand, this, _warnBacklog).call(this, due);
  const skip = new Set(this.currentDeferral()?.holds.map(([owner]) => owner));
  if (!_classPrivateFieldGet2(_options, this).disabled()) await _classPrivateFieldGet2(_options, this).armFallback(nowMs + DRIVE_FALLBACK_DELAY_MS);
  for (const stale of due) {
    if (_classPrivateFieldGet2(_options, this).disabled()) return deferred;
    const row = _classPrivateFieldGet2(_options, this).queue.dueRow(stale.id, nowMs);
    if (!row) continue;
    if (skip.has(row.capability)) continue;
    const dispatch = await _classPrivateFieldGet2(_options, this).resolveDispatch(row.capability);
    if (!dispatch) {
      _assertClassBrand(_JobDriver_brand, this, _holdOwnerless).call(this, row);
      skip.add(row.capability);
      continue;
    }
    let takeover = false;
    if (row.singleflight === 1 && row.running === 1) {
      if (!isHungRow(row, nowMs)) {
        console.warn(`Skipping job ${row.id}: previous execution still running`);
        continue;
      }
      console.warn(`Forcing reset of hung job ${row.id} (started ${Math.round((nowMs - (row.execution_started_at ?? 0)) / 1e3)}s ago)`);
      takeover = true;
    }
    const claim = _classPrivateFieldGet2(_options, this).queue.claim(row.id, nowMs, takeover);
    _classPrivateFieldSet2(_claimedThisPass, this, _classPrivateFieldGet2(_claimedThisPass, this) + 1);
    try {
      const failure = await _assertClassBrand(_JobDriver_brand, this, _driveJob).call(this, row, claim, dispatch);
      if (failure) {
        deferred ??= {
          failure,
          owners: /* @__PURE__ */ new Set()
        };
        deferred.owners.add(row.capability);
        skip.add(row.capability);
        _classPrivateFieldGet2(_heldOwners, this).set(row.capability, Date.now() + DEADMAN_ALARM_DELAY_MS);
        _classPrivateFieldGet2(_ownerlessOwners, this).delete(row.capability);
      }
    } finally {
      _classPrivateFieldGet2(_options, this).queue.release(claim);
    }
  }
  return deferred;
}
__name(_driveDueJobs, "_driveDueJobs");
async function _driveJob(row, claim, dispatch) {
  const { queue, disabled } = _classPrivateFieldGet2(_options, this);
  const owned = /* @__PURE__ */ __name(() => queue.isCurrent(claim), "owned");
  const job = jobFromRow(row);
  const maxAttempts = job.retry?.maxAttempts ?? DEFAULT_JOB_RETRY.maxAttempts;
  const prior = row.attempts ?? 0;
  const unreportedLimit = Math.max(maxAttempts, MIN_UNREPORTED_ATTEMPTS);
  if (prior >= unreportedLimit) _assertClassBrand(_JobDriver_brand, this, _emitSafely).call(this, "job:exhausted", {
    capability: row.capability,
    fn: row.fn,
    id: row.id,
    attempts: prior
  });
  if (prior >= unreportedLimit && dispatch.onJobError) {
    let outcome2 = void 0;
    try {
      outcome2 = await dispatch.onJobError?.({
        job,
        attempt: prior
      }, attemptsExhaustedError(row));
    } catch (hookError) {
      console.error(`Job failure hook threw for ${row.id}`, hookError);
    }
    if (disabled()) return void 0;
    queue.applyOutcome(claim, outcome2 ?? void 0);
    return;
  }
  if (prior >= unreportedLimit) queue.setTime(row.id, Date.now() + backoffDelay(prior - unreportedLimit + 1, {
    baseMs: DEADMAN_ALARM_DELAY_MS,
    maxMs: MAX_EXHAUSTED_BACKOFF_MS,
    jitter: false
  }));
  let attempt = prior;
  const slowWatchdog = setTimeout(() => {
    const seconds = Math.round(hungTimeoutMs(row) / 1e3);
    console.warn(`Job ${row.id} (${row.capability}/${row.fn}) has been dispatching for over ${seconds}s. Long dispatches starve every other job on this object; onJob must detach unbounded work and return.`);
    try {
      _classPrivateFieldGet2(_options, this).emit("job:slow_dispatch", {
        capability: row.capability,
        fn: row.fn,
        id: row.id,
        thresholdMs: hungTimeoutMs(row)
      });
    } catch {
    }
  }, hungTimeoutMs(row));
  let outcome;
  try {
    outcome = await _classPrivateFieldGet2(_alarmScope, this).run({ executing: row }, () => tryN(prior >= unreportedLimit ? 1 : maxAttempts, async (local) => {
      if (local > 1 && !owned()) return SUPERSEDED;
      attempt = prior + local;
      if (local > 1) queue.setAttempts(row.id, prior + 1);
      if (await _classPrivateFieldGet2(_options, this).commitAttempt(row.id, _classPrivateFieldGet2(_outstandingByJob, this).has(row.id))) {
        await _assertClassBrand(_JobDriver_brand, this, _sealCrashedJob).call(this, row.id);
        return SUPERSEDED;
      }
      if (disabled() || !owned()) return SUPERSEDED;
      try {
        const result = await dispatch.onJob({
          job,
          attempt
        });
        if (!_classPrivateFieldGet2(_outstandingByJob, this).has(row.id)) _assertClassBrand(_JobDriver_brand, this, _attemptSettled).call(this, row.id);
        return result;
      } catch (error) {
        if (!isIsolateEndingError(error) && !_classPrivateFieldGet2(_outstandingByJob, this).has(row.id)) _assertClassBrand(_JobDriver_brand, this, _attemptSettled).call(this, row.id);
        try {
          if (owned()) queue.setAttempts(row.id, prior);
        } catch {
        }
        throw error;
      }
    }, {
      baseDelayMs: job.retry?.baseDelayMs ?? DEFAULT_JOB_RETRY.baseDelayMs,
      maxDelayMs: job.retry?.maxDelayMs ?? DEFAULT_JOB_RETRY.maxDelayMs,
      shouldRetry: /* @__PURE__ */ __name((error) => !isDurableObjectResetError(error) && !isDurableObjectMemoryLimitReset(error), "shouldRetry")
    }));
  } catch (error) {
    if (disabled()) return void 0;
    let heldForMs = 0;
    const holdSpent = isPlatformFailure(error) && dispatch.onJobError !== void 0 && !isDurableObjectMemoryLimitReset(error) && !isDurableObjectResetError(error) && owned() && (heldForMs = Date.now() - queue.markHeld(row.id, Date.now())) >= MAX_HOLD_MS;
    if (isPlatformFailure(error) && !holdSpent) {
      const failure = new AttributedPlatformFailure(row, error);
      if (isDurableObjectMemoryLimitReset(error) || isDurableObjectResetError(error)) {
        try {
          if (owned()) queue.clearRunning(row.id);
        } catch {
        }
        console.warn(`Deferring job ${row.id} to a fresh invocation after a platform failure; the job is preserved.`);
        throw failure;
      }
      try {
        if (owned()) queue.clearRunning(row.id);
      } catch {
      }
      console.warn(`Deferring job ${row.id} and the rest of ${JSON.stringify(row.capability)}'s due jobs by ${DEADMAN_ALARM_DELAY_MS / 1e3}s after a platform failure; the jobs are preserved.`);
      return failure;
    }
    if (holdSpent) {
      _assertClassBrand(_JobDriver_brand, this, _emitSafely).call(this, "job:hold_limit", {
        capability: row.capability,
        fn: row.fn,
        id: row.id,
        heldForMs
      });
      console.error(`Job ${row.id} (${row.capability}/${row.fn}) kept failing with platform errors for ${MAX_HOLD_MS / 6e4} minutes; reporting it to its owner as a failure`);
    }
    try {
      outcome = await dispatch.onJobError?.({
        job,
        attempt
      }, error);
    } catch (hookError) {
      console.error(`Job failure hook threw for ${row.id}`, hookError);
    }
  } finally {
    clearTimeout(slowWatchdog);
  }
  if (disabled()) return void 0;
  if (outcome === SUPERSEDED) return void 0;
  queue.applyOutcome(claim, outcome ?? void 0);
}
__name(_driveJob, "_driveJob");
function _holdOwnerless(row) {
  const ageMs = Date.now() - row.created_at * 1e3;
  const retryInMs = Math.min(MAX_EXHAUSTED_BACKOFF_MS, Math.max(OWNERLESS_RETRY_MS, Math.floor(ageMs / 2)));
  _classPrivateFieldGet2(_heldOwners, this).set(row.capability, Date.now() + retryInMs);
  _classPrivateFieldGet2(_ownerlessOwners, this).add(row.capability);
  if (_classPrivateFieldGet2(_reportedOwnerless, this).has(row.capability)) return;
  _classPrivateFieldGet2(_reportedOwnerless, this).add(row.capability);
  console.error(`No installed capability or host handler for job ${row.id} (owner ${JSON.stringify(row.capability)}); keeping it and looking again in ${Math.round(retryInMs / 1e3)}s`);
  _assertClassBrand(_JobDriver_brand, this, _emitSafely).call(this, "job:owner_missing", {
    capability: row.capability,
    fn: row.fn,
    id: row.id
  });
}
__name(_holdOwnerless, "_holdOwnerless");
function _emitSafely(type, payload) {
  try {
    _classPrivateFieldGet2(_options, this).emit(type, payload);
  } catch {
  }
}
__name(_emitSafely, "_emitSafely");
function _warnBacklog(due) {
  const counts = /* @__PURE__ */ new Map();
  for (const row of due) counts.set(row.capability, (counts.get(row.capability) ?? 0) + 1);
  for (const [owner, count] of counts) {
    if (count < JOB_BACKLOG_WARNING_THRESHOLD) continue;
    try {
      console.warn(`Processing ${count} due jobs for ${JSON.stringify(owner)} in a single alarm cycle. This usually means one-shot jobs are pushed repeatedly without a stable id.`);
      _classPrivateFieldGet2(_options, this).emit("job:backlog_warning", {
        capability: owner,
        count
      });
    } catch {
    }
  }
}
__name(_warnBacklog, "_warnBacklog");
async function _clearMemoryLimitStrikes() {
  const { storage } = _classPrivateFieldGet2(_options, this);
  try {
    const prior = await storage.get(OOM_ALARM_STRIKES_KEY);
    if (typeof prior === "number" && prior > 0) await storage.delete(OOM_ALARM_STRIKES_KEY);
  } catch {
  }
}
__name(_clearMemoryLimitStrikes, "_clearMemoryLimitStrikes");
async function _ownersNotInstalled(owners) {
  const missing = [];
  for (const owner of new Set(owners)) if (!await _classPrivateFieldGet2(_options, this).resolveDispatch(owner).catch(() => "installed")) missing.push(owner);
  return missing;
}
__name(_ownersNotInstalled, "_ownersNotInstalled");
async function _handleMemoryLimitReset(error, executing) {
  const { queue } = _classPrivateFieldGet2(_options, this);
  const first = _classPrivateFieldGet2(_strike, this) === void 0;
  _classPrivateFieldSet2(_strikeRecordedThisIsolate, this, true);
  _classPrivateFieldGet2(_strike, this) ?? _classPrivateFieldSet2(_strike, this, _assertClassBrand(_JobDriver_brand, this, _recordMemoryLimitStrike).call(this, error));
  const strike = await _classPrivateFieldGet2(_strike, this);
  try {
    if (executing) {
      if (strike.sealed) queue.delete(executing.id);
      else if (strike.nextTime !== void 0) queue.retime(executing.id, strike.nextTime);
    }
  } catch {
  }
  try {
    await _classPrivateFieldGet2(_options, this).onMemoryLimit({
      sealed: strike.sealed,
      nextTime: strike.nextTime,
      executing: executing ? jobFromRow(executing) : void 0,
      purgedRecoveryLoopJobs: first ? strike.purgedRecoveryLoopJobs : void 0
    });
  } catch {
  }
  if (!first) return;
  try {
    await _classPrivateFieldGet2(_options, this).rearm();
  } catch {
  }
  try {
    await _classPrivateFieldGet2(_options, this).storage.sync();
    _classPrivateFieldGet2(_options, this).reset(`Alarm memory-limit strike ${strike.strikes}/${strike.limit}${strike.sealed ? " (sealed)" : ""}; resetting isolate (#1825)`);
  } catch {
  }
}
__name(_handleMemoryLimitReset, "_handleMemoryLimitReset");
async function _recordMemoryLimitStrike(error) {
  const { queue, storage } = _classPrivateFieldGet2(_options, this);
  let strikes = 1;
  let counted = true;
  try {
    const prior = await storage.get(OOM_ALARM_STRIKES_KEY);
    strikes = (typeof prior === "number" ? prior : 0) + 1;
    await storage.put(OOM_ALARM_STRIKES_KEY, strikes);
  } catch {
    counted = false;
  }
  const limit = _classPrivateFieldGet2(_options, this).maxMemoryLimitStrikes() ?? DEFAULT_MAX_ALARM_MEMORY_LIMIT_STRIKES;
  const sealed = strikes >= limit;
  const strikeLabel = counted ? `strike ${strikes}/${limit}` : "strike not counted: storage rejected it after the reset";
  console.error(`Alarm hit a Durable Object memory-limit reset (${strikeLabel}${sealed ? ", sealing recovery" : ", will retry with backoff"}). Breaking the platform alarm-retry loop (#1825).`, error instanceof Error ? error.message : String(error));
  const nextTime = sealed ? void 0 : Date.now() + Math.min(300, 30 * strikes) * 1e3;
  let purgedRecoveryLoopJobs;
  let ownerless = [];
  try {
    ownerless = await _assertClassBrand(_JobDriver_brand, this, _ownersNotInstalled).call(this, queue.recoveryLoopOwners());
    if (sealed) purgedRecoveryLoopJobs = queue.recoveryLoopJobs(ownerless);
  } catch {
  }
  try {
    if (sealed) queue.purgeRecoveryLoopJobs(ownerless);
    else if (nextTime !== void 0) queue.delayRecoveryLoopJobs(nextTime, ownerless);
  } catch {
  }
  if (sealed) try {
    await storage.delete(OOM_ALARM_STRIKES_KEY);
  } catch {
  }
  try {
    _classPrivateFieldGet2(_options, this).emit("alarm:memory_limit_reset", {
      strikes,
      limit,
      sealed,
      error: error instanceof Error ? error.message : String(error)
    });
  } catch {
  }
  return {
    strikes,
    limit,
    sealed,
    nextTime,
    purgedRecoveryLoopJobs
  };
}
__name(_recordMemoryLimitStrike, "_recordMemoryLimitStrike");
function isIsolateEndingError(error) {
  return isDurableObjectMemoryLimitReset(error) || isDurableObjectResetError(error);
}
__name(isIsolateEndingError, "isIsolateEndingError");
var CLOSING = 2;
var CLOSED = 3;
function isBenignTeardownError(ws, error) {
  const state = ws.readyState;
  if (state !== CLOSING && state !== CLOSED) return false;
  if (typeof error !== "object" || error === null) return false;
  const typed = error;
  if (typed.retryable === true) return true;
  const message = typeof typed.message === "string" ? typed.message : "";
  return /Network connection lost|WebSocket peer disconnected/i.test(message);
}
__name(isBenignTeardownError, "isBenignTeardownError");
var LEGACY_NAME_STORAGE_KEY = "__ps_name";
var FACET_WAKE = "cf:facet-wake";
var FACET_DRIVE_BUDGET_MS = 5e3;
var FACET_DRIVE_RECHECK_MS = 3e4;
var FACET_DRIVE_UNREPORTED_LIMIT = 3;
var FACET_DRIVE_MAX_BACKOFF_MS = 60 * 6e4;
function facetDriveKey(key) {
  return `cf_agents:facet_drives:${key}`;
}
__name(facetDriveKey, "facetDriveKey");
function facetDriveNotBefore(drives) {
  if (!drives || drives.count < FACET_DRIVE_UNREPORTED_LIMIT) return 0;
  const over = drives.count - FACET_DRIVE_UNREPORTED_LIMIT;
  return drives.at + backoffDelay(over + 1, {
    baseMs: FACET_DRIVE_RECHECK_MS,
    maxMs: FACET_DRIVE_MAX_BACKOFF_MS,
    jitter: false
  });
}
__name(facetDriveNotBefore, "facetDriveNotBefore");
var FACET_UNSETTLED_PREFIX = "cf_agents:facet_unsettled:";
var FACET_UNSETTLED_LIMIT = 3;
var FACET_REPORT_RETRY_MS = 100;
var FACET_REPORT_RETRY_MAX_MS = 3e4;
var LEGACY_HANDOVER_OWNERS = [
  "queue",
  "scheduler",
  "tasks"
];
function facetWakeOwner(key) {
  return `${FACET_WAKE}:${key}`;
}
__name(facetWakeOwner, "facetWakeOwner");
function facetWakeJobId(key) {
  return `facet:${key}`;
}
__name(facetWakeJobId, "facetWakeJobId");
function mutableRequest(request) {
  return new Request(request);
}
__name(mutableRequest, "mutableRequest");
function decodeProps(header) {
  const trimmed = header.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const binary = atob(header);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}
__name(decodeProps, "decodeProps");
function defaultFetchErrorResponse(request) {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Internal Server Error", { status: 500 });
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(1011, "Uncaught exception during session setup");
  return new Response(null, {
    status: 101,
    webSocket: pair[0]
  });
}
__name(defaultFetchErrorResponse, "defaultFetchErrorResponse");
var lifecycleEventSinks = /* @__PURE__ */ new WeakMap();
var lifecycleRouteTransports = /* @__PURE__ */ new WeakMap();
var lifecycleHostInvokers = /* @__PURE__ */ new WeakMap();
var facetWakeForgetters = /* @__PURE__ */ new WeakMap();
var schemaForgetters = /* @__PURE__ */ new WeakMap();
var instanceListers = /* @__PURE__ */ new WeakMap();
var lifecycleStartupScope = new AsyncLocalStorage2();
function namedInstanceJobs(jobs, capabilityId) {
  const prefix = `${capabilityId}:`;
  const stored = /* @__PURE__ */ __name((id) => `${prefix}${id}`, "stored");
  return Object.freeze({
    push: /* @__PURE__ */ __name(async (options) => ownJob(await jobs.push({
      ...options,
      id: stored(options.id ?? crypto.randomUUID())
    }), prefix), "push"),
    cancel: /* @__PURE__ */ __name((id) => jobs.cancel(stored(id)), "cancel"),
    reschedule: /* @__PURE__ */ __name((id, time) => jobs.reschedule(stored(id), time), "reschedule"),
    get: /* @__PURE__ */ __name((id) => {
      const job = jobs.get(stored(id));
      return job && ownJob(job, prefix);
    }, "get"),
    list: /* @__PURE__ */ __name(() => jobs.list().map((job) => ownJob(job, prefix)), "list"),
    rearm: /* @__PURE__ */ __name(() => jobs.rearm(), "rearm"),
    attemptsCounted: /* @__PURE__ */ __name((id) => jobs.attemptsCounted(stored(id)), "attemptsCounted")
  });
}
__name(namedInstanceJobs, "namedInstanceJobs");
function ownJob(job, prefix) {
  return job.id.startsWith(prefix) ? {
    ...job,
    id: job.id.slice(prefix.length)
  } : job;
}
__name(ownJob, "ownJob");
function withInstance(payload, instance) {
  return payload !== null && typeof payload === "object" ? {
    ...payload,
    instance
  } : {
    value: payload,
    instance
  };
}
__name(withInstance, "withInstance");
var CATCH_ALL_HOOKS = ["onRequest", "onWebSocketUpgrade"];
var _host = /* @__PURE__ */ new WeakMap();
var _ctx = /* @__PURE__ */ new WeakMap();
var _parentClassName = /* @__PURE__ */ new WeakMap();
var _capabilities = /* @__PURE__ */ new WeakMap();
var _capabilityRunner = /* @__PURE__ */ new WeakMap();
var _jobQueue = /* @__PURE__ */ new WeakMap();
var _jobDriver = /* @__PURE__ */ new WeakMap();
var _status = /* @__PURE__ */ new WeakMap();
var _alarmRearmQueue = /* @__PURE__ */ new WeakMap();
var _rearmRequestedDuringStart = /* @__PURE__ */ new WeakMap();
var _pendingEvents = /* @__PURE__ */ new WeakMap();
var _alarmsDisabled = /* @__PURE__ */ new WeakMap();
var _capabilitiesLocked = /* @__PURE__ */ new WeakMap();
var _handlersInstalled = /* @__PURE__ */ new WeakMap();
var _Lifecycle_brand = /* @__PURE__ */ new WeakSet();
var _drivingFromRoot = /* @__PURE__ */ new WeakMap();
var _reportedWake = /* @__PURE__ */ new WeakMap();
var _lastWakeStamp = /* @__PURE__ */ new WeakMap();
var _startup = /* @__PURE__ */ new WeakMap();
var _startupToken = /* @__PURE__ */ new WeakMap();
var _beforeStartup = /* @__PURE__ */ new WeakMap();
var _legacyName = /* @__PURE__ */ new WeakMap();
var _props = /* @__PURE__ */ new WeakMap();
var _hostSchema = /* @__PURE__ */ new WeakMap();
var _driveDeferral = /* @__PURE__ */ new WeakMap();
var _reportFailures = /* @__PURE__ */ new WeakMap();
var _reportRetry = /* @__PURE__ */ new WeakMap();
var _reportedMissing = /* @__PURE__ */ new WeakMap();
var _schemaVersions = /* @__PURE__ */ new WeakMap();
var _alarmsRunning = /* @__PURE__ */ new WeakMap();
var Lifecycle = class Lifecycle2 {
  static {
    __name(this, "Lifecycle");
  }
  /**
  * Construct and install a lifecycle in one explicit operation.
  *
  * @param host - The Durable Object whose runtime handlers the lifecycle owns.
  * @returns The installed lifecycle.
  */
  static install(host, options) {
    const lifecycle = new Lifecycle2(host, options);
    lifecycle.installHandlers();
    return lifecycle;
  }
  /**
  * Bind a lifecycle to a Durable Object instance without mutating its handlers.
  *
  * @param host - The Durable Object whose runtime lifecycle this object owns.
  * @param options - Policy configuration for this lifecycle.
  */
  constructor(host, options) {
    _classPrivateMethodInitSpec(this, _Lifecycle_brand);
    _classPrivateFieldInitSpec(this, _host, void 0);
    _classPrivateFieldInitSpec(this, _ctx, void 0);
    _classPrivateFieldInitSpec(this, _parentClassName, void 0);
    _classPrivateFieldInitSpec(this, _capabilities, []);
    _classPrivateFieldInitSpec(this, _capabilityRunner, new CapabilityRunner(() => _classPrivateFieldGet2(_capabilities, this)));
    _classPrivateFieldInitSpec(this, _jobQueue, void 0);
    _classPrivateFieldInitSpec(this, _jobDriver, void 0);
    _classPrivateFieldInitSpec(this, _status, "zero");
    _classPrivateFieldInitSpec(this, _alarmRearmQueue, Promise.resolve());
    _classPrivateFieldInitSpec(this, _rearmRequestedDuringStart, false);
    _classPrivateFieldInitSpec(this, _pendingEvents, []);
    _classPrivateFieldInitSpec(this, _alarmsDisabled, false);
    _classPrivateFieldInitSpec(this, _capabilitiesLocked, false);
    _classPrivateFieldInitSpec(this, _handlersInstalled, false);
    _classPrivateFieldInitSpec(this, _drivingFromRoot, false);
    _classPrivateFieldInitSpec(this, _reportedWake, null);
    _classPrivateFieldInitSpec(this, _lastWakeStamp, 0);
    _classPrivateFieldInitSpec(this, _startup, void 0);
    _classPrivateFieldInitSpec(this, _startupToken, {});
    _classPrivateFieldInitSpec(this, _beforeStartup, []);
    _classPrivateFieldInitSpec(this, _legacyName, void 0);
    _classPrivateFieldInitSpec(this, _props, void 0);
    _classPrivateFieldInitSpec(this, _hostSchema, void 0);
    _classPrivateFieldInitSpec(this, _driveDeferral, void 0);
    _classPrivateFieldInitSpec(this, _reportFailures, 0);
    _classPrivateFieldInitSpec(this, _reportRetry, void 0);
    _classPrivateFieldInitSpec(this, _reportedMissing, /* @__PURE__ */ new Set());
    _classPrivateFieldInitSpec(this, _schemaVersions, void 0);
    _classPrivateFieldInitSpec(this, _alarmsRunning, 0);
    _classPrivateFieldSet2(_host, this, host);
    _classPrivateFieldSet2(_ctx, this, _classPrivateFieldGet2(_host, this).ctx);
    _classPrivateFieldSet2(_parentClassName, this, _classPrivateFieldGet2(_host, this).constructor.name);
    _classPrivateFieldSet2(_schemaVersions, this, new SchemaVersions(_classPrivateFieldGet2(_ctx, this).storage));
    _classPrivateFieldSet2(_jobQueue, this, new JobQueue(_classPrivateFieldGet2(_ctx, this).storage, _classPrivateFieldGet2(_schemaVersions, this).forCapability("", () => _classPrivateFieldGet2(_status, this) === "starting")));
    facetWakeForgetters.set(this, (key) => _assertClassBrand(_Lifecycle_brand, this, _forgetFacetWakes).call(this, key));
    instanceListers.set(this, (stored) => _assertClassBrand(_Lifecycle_brand, this, _instances).call(this, stored));
    schemaForgetters.set(this, (id) => _classPrivateFieldGet2(_schemaVersions, this).forget(id));
    registerFacetWakeArmer(this, (address, time) => _assertClassBrand(_Lifecycle_brand, this, _holdFacetWake).call(this, address, time, 0));
    _classPrivateFieldSet2(_jobDriver, this, new JobDriver({
      queue: _classPrivateFieldGet2(_jobQueue, this),
      storage: _classPrivateFieldGet2(_ctx, this).storage,
      disabled: /* @__PURE__ */ __name(() => _classPrivateFieldGet2(_alarmsDisabled, this), "disabled"),
      resolveDispatch: /* @__PURE__ */ __name((owner) => _assertClassBrand(_Lifecycle_brand, this, _resolveJobDispatch).call(this, owner), "resolveDispatch"),
      maxMemoryLimitStrikes: /* @__PURE__ */ __name(() => options?.maxAlarmMemoryLimitStrikes, "maxMemoryLimitStrikes"),
      onMemoryLimit: /* @__PURE__ */ __name(async (context) => {
        await _classPrivateFieldGet2(_capabilityRunner, this).memoryLimit(context);
        await runInLifecycleHostContext({ host: _classPrivateFieldGet2(_host, this) }, () => _classPrivateFieldGet2(_host, this).onAlarmMemoryLimit?.(context));
      }, "onMemoryLimit"),
      emit: /* @__PURE__ */ __name((type, payload) => _assertClassBrand(_Lifecycle_brand, this, _emitCapabilityEvent).call(this, {
        source: "lifecycle",
        type,
        payload
      }), "emit"),
      rearm: /* @__PURE__ */ __name((deferral) => _assertClassBrand(_Lifecycle_brand, this, _rearm).call(this, deferral), "rearm"),
      drivenByRoot: /* @__PURE__ */ __name(() => _classPrivateFieldGet2(_drivingFromRoot, this), "drivenByRoot"),
      commitAttempt: /* @__PURE__ */ __name(async (jobId2, live) => {
        if (!_classPrivateFieldGet2(_drivingFromRoot, this)) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          return false;
        }
        const kv = _classPrivateFieldGet2(_ctx, this).storage.kv;
        const key = FACET_UNSETTLED_PREFIX + jobId2;
        const unsettled = kv.get(key) ?? 0;
        if (!live) {
          if (unsettled >= FACET_UNSETTLED_LIMIT) {
            kv.delete(key);
            return true;
          }
          kv.put(key, unsettled + 1);
        }
        await _classPrivateFieldGet2(_ctx, this).storage.sync();
        return false;
      }, "commitAttempt"),
      attemptSettled: /* @__PURE__ */ __name((jobId2) => _assertClassBrand(_Lifecycle_brand, this, _clearFacetUnsettled).call(this, jobId2), "attemptSettled"),
      armFallback: /* @__PURE__ */ __name(async (time) => {
        if (_assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this)) return;
        await _classPrivateFieldGet2(_ctx, this).storage.setAlarm(time);
      }, "armFallback"),
      reset: /* @__PURE__ */ __name((reason) => {
        setTimeout(() => abortWithoutAlarmRetry(_classPrivateFieldGet2(_ctx, this), reason), 0);
      }, "reset")
    }));
  }
  /**
  * Install platform fetch, alarm, and hibernating WebSocket handlers.
  *
  * Existing handlers are preserved for framework-owned dispatch such as the
  * Agent's sub-agent router and alarm circuit breaker. Calling this method
  * more than once is an error.
  */
  installHandlers() {
    if (_classPrivateFieldGet2(_handlersInstalled, this)) throw new Error("Durable Object lifecycle handlers are already installed");
    _classPrivateFieldSet2(_handlersInstalled, this, true);
    const handlers = {
      fetch: this.fetch.bind(this),
      alarm: this.alarm.bind(this),
      webSocketMessage: this.webSocketMessage.bind(this),
      webSocketClose: this.webSocketClose.bind(this),
      webSocketError: this.webSocketError.bind(this)
    };
    for (const [name, handler] of Object.entries(handlers)) {
      if (name in _classPrivateFieldGet2(_host, this)) continue;
      Object.defineProperty(_classPrivateFieldGet2(_host, this), name, {
        value: handler,
        configurable: true
      });
    }
  }
  /**
  * Add a reusable capability before this lifecycle starts.
  *
  * Capabilities dispatch in registration order, except that a capability
  * declaring `claims: "catch-all"` always comes last, whenever it was
  * installed. Catch-alls are unique per dispatch hook: two may coexist
  * when they claim disjoint traffic (one `onRequest`, one
  * `onWebSocketUpgrade`), but a second catch-all for the same hook could
  * never be reached and is refused.
  *
  * @param capability - The capability to add.
  * @returns This lifecycle.
  */
  use(capability) {
    if (_classPrivateFieldGet2(_capabilitiesLocked, this)) throw new Error("Lifecycle capabilities must be added before startup");
    const order = capability instanceof LifecycleCapability ? capabilityInstallOrder(capability) : [capability];
    if (capability instanceof LifecycleCapability) checkDerivedName(capability, false);
    for (const each of order) _assertClassBrand(_Lifecycle_brand, this, _useOne).call(this, each);
    return this;
  }
  /** @internal Deliver a generic capability envelope to this Lifecycle. */
  route(envelope) {
    return _assertClassBrand(_Lifecycle_brand, this, _dispatchRoute).call(this, envelope);
  }
  /**
  * Execute SQL queries against the Durable Object's database
  * @template T Type of the returned rows
  * @param strings SQL query template strings
  * @param values Values to be inserted into the query
  * @returns Array of query results
  */
  sql(strings, ...values) {
    let query = "";
    try {
      query = strings.reduce((acc, str, i) => acc + str + (i < values.length ? "?" : ""), "");
      return [..._classPrivateFieldGet2(_ctx, this).storage.sql.exec(query, ...values)];
    } catch (error) {
      console.error(`failed to execute sql query: ${query}`, error);
      throw error;
    }
  }
  /**
  * Handle an incoming request for the owning Durable Object.
  *
  * Non-upgrade requests run through the capability middleware chain first,
  * then fall through to the host's `onRequest`.
  */
  async fetch(request) {
    try {
      const encodedProps = request.headers.get("x-agents-lifecycle-props");
      if (encodedProps) {
        _classPrivateFieldSet2(_props, this, decodeProps(encodedProps));
        request = mutableRequest(request);
        request.headers.delete("x-agents-lifecycle-props");
      }
      await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        const capabilityResponse = await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).request({ request }));
        if (capabilityResponse !== void 0) return capabilityResponse;
        if (_classPrivateFieldGet2(_host, this).onRequest) return await runInLifecycleHostContext({
          host: _classPrivateFieldGet2(_host, this),
          request
        }, () => _classPrivateFieldGet2(_host, this).onRequest(request));
        return new Response("Not implemented", { status: 404 });
      } else {
        const upgradeResponse = await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).webSocketUpgrade({ request }));
        if (upgradeResponse !== void 0) return upgradeResponse;
        return new Response("WebSocket upgrades are not enabled on this Durable Object. Install a capability that claims them (e.g. WebSockets).", { status: 404 });
      }
    } catch (err) {
      console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "fetch"), err);
      return _assertClassBrand(_Lifecycle_brand, this, _respondToFetchError).call(this, request, err);
    }
  }
  /** @internal Dispatch a hibernating WebSocket message. */
  async webSocketMessage(ws, message) {
    try {
      await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
      await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).webSocketMessage(ws, message));
    } catch (e) {
      console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "webSocketMessage"), e);
    }
  }
  /** @internal Dispatch a hibernating WebSocket close. */
  async webSocketClose(ws, code, reason, wasClean) {
    try {
      await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
      await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).webSocketClose(ws, code, reason, wasClean));
    } catch (e) {
      console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "webSocketClose"), e);
    }
  }
  /** @internal Dispatch a hibernating WebSocket error. */
  async webSocketError(ws, error) {
    if (isBenignTeardownError(ws, error)) return;
    try {
      await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
      await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).webSocketError(ws, error));
    } catch (e) {
      console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "webSocketError"), e);
    }
  }
  /**
  * Start lifecycle capabilities and the owning Durable Object.
  *
  * Runtime fetch, alarm, and WebSocket entry points call this automatically.
  * RPC methods may call it explicitly because native RPC bypasses fetch.
  *
  * Concurrent callers share one startup and all observe its outcome. A call
  * made from inside that startup, such as a capability or `onStart` calling
  * back into the host, returns immediately instead of waiting on itself.
  *
  * @param props - Optional properties supplied to capability and host startup.
  *   Ignored while a startup is already in flight.
  */
  async start(props) {
    if (props !== void 0 && _classPrivateFieldGet2(_startup, this) === void 0) _classPrivateFieldSet2(_props, this, props);
    await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
  }
  /**
  * Whether lifecycle startup has completed for this instance.
  *
  * @returns `true` after capabilities and the host `onStart` have finished.
  */
  isStarted() {
    return _classPrivateFieldGet2(_status, this) === "started";
  }
  /**
  * @internal Run `prepare` at the beginning of startup, before capabilities
  * are locked and started. It is the last moment a host can add a
  * capability, and the first at which its subclass is fully constructed: a
  * host whose capabilities depend on what a subclass declares (a method
  * that reads the subclass's own fields) reads it here, not in its
  * constructor.
  *
  * If `prepare` throws, startup fails and the next event starts again,
  * calling it again: it must be safe to call twice.
  */
  internal_beforeStartup(prepare) {
    _classPrivateFieldGet2(_beforeStartup, this).push(prepare);
  }
  /**
  * The name used to address this Durable Object.
  *
  * Native `ctx.id.name` is authoritative. A read-only legacy storage fallback
  * lets objects created by older PartyServer releases migrate without new
  * name writes.
  */
  get name() {
    const name = _classPrivateFieldGet2(_ctx, this).id.name ?? _classPrivateFieldGet2(_legacyName, this);
    if (name !== void 0) return name;
    throw new Error(`${_classPrivateFieldGet2(_parentClassName, this)} could not determine its Durable Object name. Address it with idFromName() or getByName(). In local development, update Wrangler/workerd and use a current compatibility_date. newUniqueId(), idFromString(), and names over 1,024 bytes do not expose ctx.id.name. Alarms created before 2026-03-15 must be rescheduled from a named fetch or RPC handler.`);
  }
  /**
  * The host's scoped access to the Lifecycle work queue. Items pushed here
  * are dispatched to the host's `onJob` inside the host invocation
  * boundary.
  */
  get jobs() {
    return _assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, HOST_JOB_CAPABILITY);
  }
  /**
  * @internal The host's own schema version (Agent's tables), kept in the
  * same record as every capability's.
  */
  get hostSchema() {
    return _classPrivateFieldGet2(_hostSchema, this) ?? _classPrivateFieldSet2(_hostSchema, this, _classPrivateFieldGet2(_schemaVersions, this).forCapability(" ", () => _classPrivateFieldGet2(_status, this) === "starting"));
  }
  /**
  * Recompute the physical Durable Object alarm from job-queue state.
  *
  * Concurrent requests are serialized so a later durable-state change cannot
  * be overwritten by an earlier alarm calculation. The alarm is written only
  * when its time changes. Queue mutations call this automatically; it stays
  * public for composition roots and tests.
  */
  async rearmAlarm() {
    return _assertClassBrand(_Lifecycle_brand, this, _rearm).call(this);
  }
  /**
  * Keep work a job handed off at a bounded return inside the current
  * alarm's memory-limit breaker domain (#1825). Hosts call this where a
  * queue-driven callback detaches long work and returns.
  *
  * @returns True when called during an alarm invocation; false otherwise.
  */
  trackAlarmWork(work) {
    return _classPrivateFieldGet2(_jobDriver, this).trackAlarmWork(work);
  }
  /** Dispose installed capabilities in reverse registration order. */
  async dispose() {
    await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).dispose());
  }
  /** Permanently disable and clear alarms during explicit object teardown. */
  async disableAlarms() {
    _classPrivateFieldSet2(_alarmsDisabled, this, true);
    await _classPrivateFieldGet2(_alarmRearmQueue, this).catch(() => {
    });
    const facet = _assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this);
    if (!facet) {
      await _classPrivateFieldGet2(_ctx, this).storage.deleteAlarm();
      return;
    }
    await _assertClassBrand(_Lifecycle_brand, this, _reportWakeToRoot).call(this, facet, null).catch(() => {
    });
  }
  /**
  * Run one alarm invocation. The job driver owns the event loop — deadman
  * pre-arm, due-job dispatch with retry and deferral policy, the alarm
  * memory-limit circuit breaker (#1825) — and re-arms the physical alarm
  * from queue state. The host's `onAlarm()` runs after due jobs, inside
  * the host invocation boundary.
  */
  async alarm() {
    var _this$alarmsRunning;
    _classPrivateFieldSet2(_alarmsRunning, this, (_this$alarmsRunning = _classPrivateFieldGet2(_alarmsRunning, this), _this$alarmsRunning++, _this$alarmsRunning));
    try {
      await _classPrivateFieldGet2(_jobDriver, this).runAlarm(() => _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this), () => runInLifecycleHostContext({ host: _classPrivateFieldGet2(_host, this) }, async () => {
        await _classPrivateFieldGet2(_host, this).onAlarm?.();
      }));
    } finally {
      var _this$alarmsRunning3;
      _classPrivateFieldSet2(_alarmsRunning, this, (_this$alarmsRunning3 = _classPrivateFieldGet2(_alarmsRunning, this), _this$alarmsRunning3--, _this$alarmsRunning3));
    }
  }
};
function _useOne(capability) {
  const capabilityId = lifecycleCapabilityId(capability);
  if (capabilityId && _classPrivateFieldGet2(_capabilities, this).some((candidate) => lifecycleCapabilityId(candidate) === capabilityId)) {
    const instance = capability;
    const className = capability.constructor.name;
    throw new Error(instance.instanceName === void 0 ? `The default ${className} is already installed. Give this one a name: new ${className}({ name: "\u2026" })` : `${className} instance ${JSON.stringify(instance.instanceName)} is already installed. Give this one another name: new ${className}({ name: "\u2026" })`);
  }
  const catchAllIndex = _classPrivateFieldGet2(_capabilities, this).findIndex((candidate) => candidate.claims === "catch-all");
  if (capability.claims === "catch-all") {
    for (const hook of CATCH_ALL_HOOKS) {
      if (!capability[hook]) continue;
      const rival = _classPrivateFieldGet2(_capabilities, this).find((candidate) => candidate.claims === "catch-all" && candidate[hook]);
      if (!rival) continue;
      const installed = lifecycleCapabilityId(rival);
      throw new Error(`Lifecycle already has a catch-all for ${hook}${installed ? ` (${JSON.stringify(installed)})` : ""}; a second one could never be reached`);
    }
    _classPrivateFieldGet2(_capabilities, this).push(capability);
  } else _classPrivateFieldGet2(_capabilities, this).splice(catchAllIndex === -1 ? _classPrivateFieldGet2(_capabilities, this).length : catchAllIndex, 0, capability);
  if (capability instanceof LifecycleCapability) bindLifecycleCapability(capability, _assertClassBrand(_Lifecycle_brand, this, _servicesForCapability).call(this, capability.capabilityId, capability.instanceName));
}
__name(_useOne, "_useOne");
function _instances(stored) {
  const installed = _classPrivateFieldGet2(_capabilities, this).map((capability) => lifecycleCapabilityId(capability)).filter((id) => id !== void 0);
  if (!stored) return { installed };
  const known = new Set(installed);
  const found = /* @__PURE__ */ new Set();
  if (_classPrivateFieldGet2(_jobQueue, this).hasJobs()) for (const { capability } of _classPrivateFieldGet2(_ctx, this).storage.sql.exec("SELECT DISTINCT capability FROM cf_agents_jobs").toArray()) {
    if (capability === "host") continue;
    if (capability.startsWith(`${FACET_WAKE}:`)) continue;
    if (!known.has(capability)) found.add(capability);
  }
  const suffixes = new Set(_classPrivateFieldGet2(_capabilities, this).flatMap((capability) => capability instanceof LifecycleCapability && capability.instanceName !== void 0 ? [instanceSuffix(capability.instanceName)] : []));
  for (const { name } of _classPrivateFieldGet2(_ctx, this).storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cf_agents_%'").toArray()) {
    const at = name.search(/__[nc]_/);
    if (at === -1) continue;
    if (!suffixes.has(name.slice(at))) found.add(name);
  }
  return {
    installed,
    stored: [...found]
  };
}
__name(_instances, "_instances");
function _servicesForCapability(capabilityId, instanceName) {
  const named = instanceName !== void 0;
  const tag = /* @__PURE__ */ __name((value) => named ? `${capabilityId}:${value}` : value, "tag");
  const lifecycle = this;
  const envelope = /* @__PURE__ */ __name((payload) => ({
    capability: capabilityId,
    source: lifecycleRouteTransports.get(lifecycle)?.source,
    payload
  }), "envelope");
  const services = Object.freeze({
    get name() {
      return lifecycle.name;
    },
    className: _classPrivateFieldGet2(_parentClassName, this),
    storage: _classPrivateFieldGet2(_ctx, this).storage,
    sockets: Object.freeze({
      accept: /* @__PURE__ */ __name((ws, tags) => _classPrivateFieldGet2(_ctx, this).acceptWebSocket(ws, named ? tags.map(tag) : tags), "accept"),
      get: /* @__PURE__ */ __name((value) => _classPrivateFieldGet2(_ctx, this).getWebSockets(value === void 0 || !named ? value : tag(value)), "get")
    }),
    ready: /* @__PURE__ */ __name(() => _assertClassBrand(_Lifecycle_brand, this, _readyForCapabilityOperation).call(this), "ready"),
    status: /* @__PURE__ */ __name(() => _classPrivateFieldGet2(_status, this), "status"),
    jobs: named ? namedInstanceJobs(_assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, capabilityId), capabilityId) : _assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, capabilityId),
    trackAlarmWork: /* @__PURE__ */ __name((work) => _classPrivateFieldGet2(_jobDriver, this).trackAlarmWork(work), "trackAlarmWork"),
    runInHostContext: /* @__PURE__ */ __name(async (fn, scope) => _assertClassBrand(_Lifecycle_brand, this, _runInHostBoundary).call(this, fn, scope), "runInHostContext"),
    events: Object.freeze({ emit: /* @__PURE__ */ __name((type, payload) => _assertClassBrand(_Lifecycle_brand, this, _emitCapabilityEvent).call(this, {
      source: named ? capabilityId.slice(0, -(instanceName.length + 1)) : capabilityId,
      type,
      payload: named ? withInstance(payload, instanceName) : payload
    }), "emit") }),
    schema: _classPrivateFieldGet2(_schemaVersions, this).forCapability(capabilityId, () => _classPrivateFieldGet2(_status, this) === "starting"),
    routes: Object.freeze({
      get source() {
        return lifecycleRouteTransports.get(lifecycle)?.source;
      },
      toRoot: /* @__PURE__ */ __name((payload) => {
        const transport = lifecycleRouteTransports.get(lifecycle);
        return transport ? transport.toRoot(envelope(payload)) : _assertClassBrand(_Lifecycle_brand, this, _dispatchRoute).call(this, envelope(payload));
      }, "toRoot"),
      to: /* @__PURE__ */ __name((target, payload) => {
        const transport = lifecycleRouteTransports.get(lifecycle);
        if (!transport) throw new Error("Lifecycle has no transport for routed capabilities");
        return transport.to(target, envelope(payload));
      }, "to")
    })
  });
  registerFacetWakeArmer(services, (address, time) => _assertClassBrand(_Lifecycle_brand, this, _holdFacetWake).call(this, address, time, 0));
  registerSchemaHandles(services, (id) => _classPrivateFieldGet2(_schemaVersions, this).forCapability(id, () => _classPrivateFieldGet2(_status, this) === "starting"));
  return services;
}
__name(_servicesForCapability, "_servicesForCapability");
function _runInHostBoundary(fn, scope) {
  const boundary = lifecycleHostInvokers.get(this);
  return Promise.resolve(boundary ? boundary(fn, scope) : runInLifecycleHostContext({
    host: _classPrivateFieldGet2(_host, this),
    connection: scope?.connection,
    request: scope?.request
  }, fn));
}
__name(_runInHostBoundary, "_runInHostBoundary");
function _readyForCapabilityOperation() {
  return _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
}
__name(_readyForCapabilityOperation, "_readyForCapabilityOperation");
async function _dispatchRoute(envelope) {
  if (envelope.capability === FACET_WAKE) return _assertClassBrand(_Lifecycle_brand, this, _onFacetWake).call(this, envelope);
  await _assertClassBrand(_Lifecycle_brand, this, _ensureInitialized).call(this);
  return runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).route(envelope.capability, {
    source: envelope.source,
    payload: envelope.payload
  }));
}
__name(_dispatchRoute, "_dispatchRoute");
function _facetAddress() {
  return lifecycleRouteTransports.get(this)?.source;
}
__name(_facetAddress, "_facetAddress");
async function _onFacetWake(envelope) {
  const message = envelope.payload;
  if (message.type === "arm") {
    if (!envelope.source) throw new Error("A facet wake needs the facet's address");
    await _assertClassBrand(_Lifecycle_brand, this, _holdFacetWake).call(this, envelope.source, message.time, message.stamp);
    return true;
  }
  if (_classPrivateFieldGet2(_drivingFromRoot, this)) return { busy: true };
  _classPrivateFieldSet2(_drivingFromRoot, this, true);
  _classPrivateFieldSet2(_driveDeferral, this, void 0);
  try {
    await this.alarm();
  } catch (error) {
    console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "facet wake"), error);
  } finally {
    _classPrivateFieldSet2(_drivingFromRoot, this, false);
  }
  const next = _assertClassBrand(_Lifecycle_brand, this, _wakeTime).call(this, _classPrivateFieldGet2(_driveDeferral, this));
  _classPrivateFieldSet2(_driveDeferral, this, void 0);
  _classPrivateFieldSet2(_reportedWake, this, next);
  return {
    next,
    stamp: _assertClassBrand(_Lifecycle_brand, this, _nextWakeStamp).call(this)
  };
}
__name(_onFacetWake, "_onFacetWake");
function _nextWakeStamp() {
  _classPrivateFieldSet2(_lastWakeStamp, this, Math.max(Date.now(), _classPrivateFieldGet2(_lastWakeStamp, this) + 1));
  return _classPrivateFieldGet2(_lastWakeStamp, this);
}
__name(_nextWakeStamp, "_nextWakeStamp");
async function _holdFacetWake(address, time, stamp) {
  const jobs = _assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, facetWakeOwner(address.key));
  const id = facetWakeJobId(address.key);
  if ((jobs.get(id)?.payload?.stamp ?? 0) > stamp) return;
  if (time === null) {
    await jobs.cancel(id);
    return;
  }
  const notBefore = facetDriveNotBefore(_classPrivateFieldGet2(_ctx, this).storage.kv.get(facetDriveKey(address.key)));
  await jobs.push({
    id,
    fn: "wake",
    time: Math.max(time, notBefore),
    payload: {
      key: address.key,
      data: address.data,
      stamp
    }
  });
}
__name(_holdFacetWake, "_holdFacetWake");
function _facetWakesDueNow() {
  if (!_classPrivateFieldGet2(_jobQueue, this).hasJobs()) return false;
  const now = Date.now();
  const prefix = `${FACET_WAKE}:`;
  const rows = _classPrivateFieldGet2(_ctx, this).storage.sql.exec(`SELECT capability, time FROM cf_agents_jobs
         WHERE substr(capability, 1, ?) = ?`, prefix.length, prefix).toArray();
  let moved = false;
  for (const { capability, time } of rows) {
    const path = capability.slice(prefix.length);
    const drives = _classPrivateFieldGet2(_ctx, this).storage.kv.get(facetDriveKey(path));
    const target = Math.max(Math.min(time, now), facetDriveNotBefore(drives));
    if (target === time) {
      if (time <= now && _classPrivateFieldGet2(_alarmsRunning, this) === 0) moved = true;
      continue;
    }
    _classPrivateFieldGet2(_jobQueue, this).setTime(facetWakeJobId(path), target);
    moved = true;
  }
  return moved;
}
__name(_facetWakesDueNow, "_facetWakesDueNow");
async function _forgetFacetWakes(key) {
  if (!_classPrivateFieldGet2(_jobQueue, this).hasJobs()) return;
  const owner = facetWakeOwner(key);
  const rows = _classPrivateFieldGet2(_ctx, this).storage.sql.exec(`SELECT capability FROM cf_agents_jobs
         WHERE capability = ? OR substr(capability, 1, ?) = ?`, owner, owner.length + 1, `${owner}/`).toArray();
  for (const { capability } of rows) {
    const path = capability.slice(14);
    await _assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, capability).cancel(facetWakeJobId(path));
    _classPrivateFieldGet2(_ctx, this).storage.kv.delete(facetDriveKey(path));
  }
  const legacy = _classPrivateFieldGet2(_ctx, this).storage.sql.exec(`SELECT capability, id FROM cf_agents_jobs
         WHERE capability IN (${LEGACY_HANDOVER_OWNERS.map(() => "?").join(", ")})
           AND (json_extract(payload, '$.owner_path_key') = ?
             OR substr(json_extract(payload, '$.owner_path_key'), 1, ?) = ?)`, ...LEGACY_HANDOVER_OWNERS, key, key.length + 1, `${key}/`).toArray();
  for (const { capability, id } of legacy) await _assertClassBrand(_Lifecycle_brand, this, _jobsForOwner).call(this, capability).cancel(id);
}
__name(_forgetFacetWakes, "_forgetFacetWakes");
function _emitCapabilityEvent(event) {
  if (event.source.trim() === "" || event.type.trim() === "") throw new Error("Lifecycle events require non-empty source and type");
  if (_classPrivateFieldGet2(_status, this) !== "started") {
    _classPrivateFieldGet2(_pendingEvents, this).push(event);
    return;
  }
  _assertClassBrand(_Lifecycle_brand, this, _publishCapabilityEvent).call(this, event);
}
__name(_emitCapabilityEvent, "_emitCapabilityEvent");
function _publishCapabilityEvent(event) {
  runWithoutCurrentAgent(() => {
    const sink = lifecycleEventSinks.get(this);
    try {
      if (!sink) {
        publishDiagnosticsEvent({
          source: event.source,
          type: event.type,
          agent: _classPrivateFieldGet2(_parentClassName, this),
          name: this.name,
          payload: event.payload,
          timestamp: Date.now()
        });
        return;
      }
      const pending = sink(event);
      if (pending !== void 0) _classPrivateFieldGet2(_ctx, this).waitUntil(Promise.resolve(pending).catch((error) => {
        _assertClassBrand(_Lifecycle_brand, this, _reportEventSinkFailure).call(this, event, error);
      }));
    } catch (error) {
      _assertClassBrand(_Lifecycle_brand, this, _reportEventSinkFailure).call(this, event, error);
    }
  });
}
__name(_publishCapabilityEvent, "_publishCapabilityEvent");
function _reportEventSinkFailure(event, error) {
  console.error(`Lifecycle event sink failed for ${event.source}:${event.type}`, error);
}
__name(_reportEventSinkFailure, "_reportEventSinkFailure");
function _deliverPendingEvents() {
  for (const event of _classPrivateFieldGet2(_pendingEvents, this).splice(0)) _assertClassBrand(_Lifecycle_brand, this, _publishCapabilityEvent).call(this, event);
}
__name(_deliverPendingEvents, "_deliverPendingEvents");
function _errorLogPrefix(handler) {
  return `Error in ${_classPrivateFieldGet2(_parentClassName, this)}:${_classPrivateFieldGet2(_ctx, this).id.name ?? "<unnamed>"} ${handler}:`;
}
__name(_errorLogPrefix, "_errorLogPrefix");
async function _respondToFetchError(request, error) {
  if (_classPrivateFieldGet2(_host, this).onFetchError) try {
    const response = await runInLifecycleHostContext({
      host: _classPrivateFieldGet2(_host, this),
      request
    }, () => _classPrivateFieldGet2(_host, this).onFetchError(request, error));
    if (response instanceof Response) return response;
  } catch (hookError) {
    console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "onFetchError"), hookError);
  }
  if (!(error instanceof Error)) throw error;
  return defaultFetchErrorResponse(request);
}
__name(_respondToFetchError, "_respondToFetchError");
function _ensureInitialized() {
  if (_classPrivateFieldGet2(_status, this) === "started") return Promise.resolve();
  if (_classPrivateFieldGet2(_startup, this) === void 0) {
    const startup = Promise.resolve().then(() => _assertClassBrand(_Lifecycle_brand, this, _runStartup).call(this)).finally(() => {
      if (_classPrivateFieldGet2(_startup, this) === startup) _classPrivateFieldSet2(_startup, this, void 0);
    });
    _classPrivateFieldSet2(_startup, this, startup);
    return startup;
  }
  if (lifecycleStartupScope.getStore()?.has(_classPrivateFieldGet2(_startupToken, this))) return Promise.resolve();
  return _classPrivateFieldGet2(_startup, this);
}
__name(_ensureInitialized, "_ensureInitialized");
async function _runStartup() {
  if (_classPrivateFieldGet2(_ctx, this).id.name === void 0 && _classPrivateFieldGet2(_legacyName, this) === void 0) _classPrivateFieldSet2(_legacyName, this, await _classPrivateFieldGet2(_ctx, this).storage.get(LEGACY_NAME_STORAGE_KEY));
  this.name;
  for (const prepare of _classPrivateFieldGet2(_beforeStartup, this)) await prepare();
  _classPrivateFieldSet2(_capabilitiesLocked, this, true);
  const scope = new Set(lifecycleStartupScope.getStore());
  scope.add(_classPrivateFieldGet2(_startupToken, this));
  let error;
  await _classPrivateFieldGet2(_ctx, this).blockConcurrencyWhile(() => lifecycleStartupScope.run(scope, async () => {
    _classPrivateFieldSet2(_status, this, "starting");
    try {
      await runWithoutCurrentAgent(() => _classPrivateFieldGet2(_capabilityRunner, this).start({ props: _classPrivateFieldGet2(_props, this) }));
      await runInLifecycleHostContext({ host: _classPrivateFieldGet2(_host, this) }, () => _classPrivateFieldGet2(_host, this).onStart?.(_classPrivateFieldGet2(_props, this)));
      _classPrivateFieldGet2(_schemaVersions, this).flush();
      _classPrivateFieldSet2(_status, this, "started");
    } catch (cause) {
      _classPrivateFieldSet2(_status, this, "zero");
      error = cause;
    }
  }));
  if (error) {
    const rearmRequested = _classPrivateFieldGet2(_rearmRequestedDuringStart, this);
    _classPrivateFieldSet2(_rearmRequestedDuringStart, this, false);
    _classPrivateFieldGet2(_pendingEvents, this).length = 0;
    if (rearmRequested) await _assertClassBrand(_Lifecycle_brand, this, _serializeAlarmWrite).call(this, () => _classPrivateFieldGet2(_jobDriver, this).armStartupFallback()).catch(() => {
    });
    throw error;
  }
  _assertClassBrand(_Lifecycle_brand, this, _deliverPendingEvents).call(this);
  if (!_assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this) && _assertClassBrand(_Lifecycle_brand, this, _facetWakesDueNow).call(this)) _classPrivateFieldSet2(_rearmRequestedDuringStart, this, true);
  if (_classPrivateFieldGet2(_rearmRequestedDuringStart, this)) {
    _classPrivateFieldSet2(_rearmRequestedDuringStart, this, false);
    await this.rearmAlarm();
    return;
  }
  await _assertClassBrand(_Lifecycle_brand, this, _restoreLostAlarm).call(this);
}
__name(_runStartup, "_runStartup");
async function _restoreLostAlarm() {
  if (_classPrivateFieldGet2(_alarmsDisabled, this)) return;
  try {
    if (!_classPrivateFieldGet2(_jobQueue, this).hasJobs()) return;
    if (!_assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this) && await _classPrivateFieldGet2(_ctx, this).storage.getAlarm() !== null) return;
    await this.rearmAlarm();
  } catch (error) {
    console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "wake check"), error);
  }
}
__name(_restoreLostAlarm, "_restoreLostAlarm");
function _clearFacetUnsettled(jobId2) {
  if (!_assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this)) return;
  const kv = _classPrivateFieldGet2(_ctx, this).storage.kv;
  const key = FACET_UNSETTLED_PREFIX + jobId2;
  if (kv.get(key) !== void 0) kv.delete(key);
}
__name(_clearFacetUnsettled, "_clearFacetUnsettled");
function _jobsForOwner(owner) {
  const rearmAfter = /* @__PURE__ */ __name(async (mutate) => {
    const result = mutate();
    await this.rearmAlarm();
    return result;
  }, "rearmAfter");
  return Object.freeze({
    push: /* @__PURE__ */ __name((options) => rearmAfter(() => _classPrivateFieldGet2(_jobQueue, this).push(owner, options)), "push"),
    cancel: /* @__PURE__ */ __name(async (id) => {
      if (!_classPrivateFieldGet2(_jobQueue, this).cancel(owner, id)) return false;
      _assertClassBrand(_Lifecycle_brand, this, _clearFacetUnsettled).call(this, id);
      await this.rearmAlarm();
      return true;
    }, "cancel"),
    reschedule: /* @__PURE__ */ __name((id, time) => rearmAfter(() => _classPrivateFieldGet2(_jobQueue, this).reschedule(owner, id, time)), "reschedule"),
    get: /* @__PURE__ */ __name((id) => _classPrivateFieldGet2(_jobQueue, this).get(owner, id), "get"),
    list: /* @__PURE__ */ __name(() => _classPrivateFieldGet2(_jobQueue, this).list(owner), "list"),
    rearm: /* @__PURE__ */ __name(() => this.rearmAlarm(), "rearm"),
    attemptsCounted: /* @__PURE__ */ __name((id) => {
      if (_classPrivateFieldGet2(_jobQueue, this).get(owner, id)) _assertClassBrand(_Lifecycle_brand, this, _clearFacetUnsettled).call(this, id);
    }, "attemptsCounted")
  });
}
__name(_jobsForOwner, "_jobsForOwner");
async function _rearm(deferral = _classPrivateFieldGet2(_jobDriver, this).currentDeferral()) {
  if (_classPrivateFieldGet2(_alarmsDisabled, this)) return;
  if (_classPrivateFieldGet2(_status, this) === "starting") {
    _classPrivateFieldSet2(_rearmRequestedDuringStart, this, true);
    return;
  }
  const facet = _assertClassBrand(_Lifecycle_brand, this, _facetAddress).call(this);
  if (facet) {
    if (_classPrivateFieldGet2(_drivingFromRoot, this)) {
      _classPrivateFieldSet2(_driveDeferral, this, deferral);
      return;
    }
    await _assertClassBrand(_Lifecycle_brand, this, _serializeAlarmWrite).call(this, async () => {
      if (_classPrivateFieldGet2(_alarmsDisabled, this)) return;
      await _assertClassBrand(_Lifecycle_brand, this, _reportWakeToRoot).call(this, facet, _assertClassBrand(_Lifecycle_brand, this, _wakeTime).call(this, deferral));
    });
    return;
  }
  await _assertClassBrand(_Lifecycle_brand, this, _serializeAlarmWrite).call(this, async () => {
    if (_classPrivateFieldGet2(_alarmsDisabled, this)) return;
    const alarm = _assertClassBrand(_Lifecycle_brand, this, _wakeTime).call(this, deferral);
    const current = await _classPrivateFieldGet2(_ctx, this).storage.getAlarm();
    if (alarm === null) {
      if (current !== null) await _classPrivateFieldGet2(_ctx, this).storage.deleteAlarm();
    } else if (current !== alarm) await _classPrivateFieldGet2(_ctx, this).storage.setAlarm(alarm);
  });
}
__name(_rearm, "_rearm");
function _wakeTime(deferral) {
  return _classPrivateFieldGet2(_jobQueue, this).nextAlarmTime(Date.now(), deferral);
}
__name(_wakeTime, "_wakeTime");
async function _reportWakeToRoot(facet, time) {
  if (time === _classPrivateFieldGet2(_reportedWake, this)) return;
  const transport = lifecycleRouteTransports.get(this);
  if (!transport) return;
  try {
    await transport.toRoot({
      capability: FACET_WAKE,
      source: facet,
      payload: {
        type: "arm",
        time,
        stamp: _assertClassBrand(_Lifecycle_brand, this, _nextWakeStamp).call(this)
      }
    });
  } catch (error) {
    _assertClassBrand(_Lifecycle_brand, this, _retryReport).call(this);
    throw error;
  }
  _classPrivateFieldSet2(_reportFailures, this, 0);
  _classPrivateFieldSet2(_reportedWake, this, time);
}
__name(_reportWakeToRoot, "_reportWakeToRoot");
function _retryReport() {
  if (_classPrivateFieldGet2(_reportRetry, this) !== void 0) return;
  _classPrivateFieldSet2(_reportFailures, this, _classPrivateFieldGet2(_reportFailures, this) + 1);
  const delay = backoffDelay(_classPrivateFieldGet2(_reportFailures, this), {
    baseMs: FACET_REPORT_RETRY_MS,
    maxMs: FACET_REPORT_RETRY_MAX_MS
  });
  _classPrivateFieldSet2(_reportRetry, this, setTimeout(() => {
    _classPrivateFieldSet2(_reportRetry, this, void 0);
    this.rearmAlarm().catch(() => {
    });
  }, delay));
}
__name(_retryReport, "_retryReport");
function _serializeAlarmWrite(write) {
  const next = _classPrivateFieldGet2(_alarmRearmQueue, this).catch(() => {
  }).then(write);
  _classPrivateFieldSet2(_alarmRearmQueue, this, next);
  return next;
}
__name(_serializeAlarmWrite, "_serializeAlarmWrite");
function _reportMissingCapability(owner) {
  if (_classPrivateFieldGet2(_reportedMissing, this).has(owner)) return;
  _classPrivateFieldGet2(_reportedMissing, this).add(owner);
  _assertClassBrand(_Lifecycle_brand, this, _emitCapabilityEvent).call(this, {
    source: "lifecycle",
    type: "capability_missing",
    payload: { capability: owner }
  });
}
__name(_reportMissingCapability, "_reportMissingCapability");
async function _resolveJobDispatch(owner) {
  if (owner.startsWith(`${FACET_WAKE}:`)) return _assertClassBrand(_Lifecycle_brand, this, _facetWakeDispatch).call(this);
  if (owner === "host") {
    const host = _classPrivateFieldGet2(_host, this);
    if (!host.onJob) return void 0;
    return { onJob: /* @__PURE__ */ __name(async (context) => runInLifecycleHostContext({ host }, () => host.onJob(context)), "onJob") };
  }
  const capability = await _classPrivateFieldGet2(_capabilityRunner, this).findById(owner);
  if (!capability) _assertClassBrand(_Lifecycle_brand, this, _reportMissingCapability).call(this, owner);
  if (!capability?.onJob) return void 0;
  const prefix = capability instanceof LifecycleCapability && capability.instanceName !== void 0 ? `${capability.capabilityId}:` : void 0;
  const own = /* @__PURE__ */ __name((context) => prefix === void 0 ? context : {
    ...context,
    job: ownJob(context.job, prefix)
  }, "own");
  return {
    onJob: /* @__PURE__ */ __name(async (context) => runWithoutCurrentAgent(() => capability.onJob(own(context))), "onJob"),
    onJobError: capability.onJobError ? async (context, error) => runWithoutCurrentAgent(() => capability.onJobError(own(context), error)) : void 0
  };
}
__name(_resolveJobDispatch, "_resolveJobDispatch");
function _facetWakeDispatch() {
  const transport = lifecycleRouteTransports.get(this);
  if (!transport) return void 0;
  const kv = _classPrivateFieldGet2(_ctx, this).storage.kv;
  return { onJob: /* @__PURE__ */ __name(async ({ job }) => {
    const payload = job.payload;
    const target = {
      key: payload.key,
      data: payload.data
    };
    const countKey = facetDriveKey(target.key);
    const drives = kv.get(countKey);
    const notBefore = facetDriveNotBefore(drives);
    if (Date.now() < notBefore) return { rescheduleAt: notBefore };
    const counted = {
      count: (drives?.count ?? 0) + 1,
      at: Date.now()
    };
    kv.put(countKey, counted);
    await _classPrivateFieldGet2(_ctx, this).storage.sync();
    const settle = /* @__PURE__ */ __name((reply) => {
      if (reply === false) {
        kv.delete(countKey);
        return null;
      }
      if (reply.busy) {
        if (drives) kv.put(countKey, drives);
        else kv.delete(countKey);
        return Date.now() + FACET_DRIVE_RECHECK_MS;
      }
      kv.delete(countKey);
      return reply.next;
    }, "settle");
    const failed = /* @__PURE__ */ __name((error) => {
      console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "facet wake"), error);
      return Math.max(Date.now() + FACET_DRIVE_RECHECK_MS, facetDriveNotBefore(counted));
    }, "failed");
    const call = transport.to(target, {
      capability: FACET_WAKE,
      source: transport.source,
      payload: { type: "drive" }
    }).then((reply) => ({
      next: settle(reply),
      stamp: reply ? reply.stamp ?? 0 : 0
    }), (error) => ({
      next: failed(error),
      stamp: 0
    }));
    let budgetTimer;
    const budget = new Promise((resolve) => {
      budgetTimer = setTimeout(() => resolve("budget"), FACET_DRIVE_BUDGET_MS);
    });
    try {
      const winner = await Promise.race([call, budget]);
      if (winner !== "budget") return winner.next === null ? void 0 : { rescheduleAt: winner.next };
    } finally {
      clearTimeout(budgetTimer);
    }
    this.trackAlarmWork(call);
    call.then(({ next, stamp }) => _assertClassBrand(_Lifecycle_brand, this, _holdFacetWake).call(this, target, next, stamp).catch((error) => console.error(_assertClassBrand(_Lifecycle_brand, this, _errorLogPrefix).call(this, "facet wake"), error)));
    return { rescheduleAt: Date.now() + FACET_DRIVE_RECHECK_MS };
  }, "onJob") };
}
__name(_facetWakeDispatch, "_facetWakeDispatch");

// node_modules/agents/dist/facet-flag-CQIsKIx7.js
var FACET_FLAG_KEY = "cf_agents_is_facet";
function storedAsFacet(kv) {
  return kv.get(FACET_FLAG_KEY) === true;
}
__name(storedAsFacet, "storedAsFacet");

// node_modules/agents/dist/release-migration.js
function removeReleaseTable(storage, table) {
  if (!storedAsFacet(storage.kv)) {
    storage.sql.exec(`DROP TABLE ${table}`);
    return;
  }
  if (storage.sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0) storage.sql.exec(`DELETE FROM ${table}`);
}
__name(removeReleaseTable, "removeReleaseTable");

// node_modules/cron-schedule/dist/utils.js
function extractDateElements(date) {
  return {
    second: date.getSeconds(),
    minute: date.getMinutes(),
    hour: date.getHours(),
    day: date.getDate(),
    month: date.getMonth(),
    weekday: date.getDay(),
    year: date.getFullYear()
  };
}
__name(extractDateElements, "extractDateElements");
function getDaysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}
__name(getDaysInMonth, "getDaysInMonth");
function getDaysBetweenWeekdays(weekday1, weekday2) {
  if (weekday1 <= weekday2) {
    return weekday2 - weekday1;
  }
  return 6 - weekday1 + weekday2 + 1;
}
__name(getDaysBetweenWeekdays, "getDaysBetweenWeekdays");

// node_modules/cron-schedule/dist/cron.js
var Cron = class {
  static {
    __name(this, "Cron");
  }
  constructor({ seconds, minutes, hours, days, months, weekdays }) {
    if (!seconds || seconds.size === 0)
      throw new Error("There must be at least one allowed second.");
    if (!minutes || minutes.size === 0)
      throw new Error("There must be at least one allowed minute.");
    if (!hours || hours.size === 0)
      throw new Error("There must be at least one allowed hour.");
    if (!months || months.size === 0)
      throw new Error("There must be at least one allowed month.");
    if ((!weekdays || weekdays.size === 0) && (!days || days.size === 0))
      throw new Error("There must be at least one allowed day or weekday.");
    this.seconds = Array.from(seconds).sort((a, b) => a - b);
    this.minutes = Array.from(minutes).sort((a, b) => a - b);
    this.hours = Array.from(hours).sort((a, b) => a - b);
    this.days = Array.from(days).sort((a, b) => a - b);
    this.months = Array.from(months).sort((a, b) => a - b);
    this.weekdays = Array.from(weekdays).sort((a, b) => a - b);
    const validateData = /* @__PURE__ */ __name((name, data, constraint) => {
      if (data.some((x) => typeof x !== "number" || x % 1 !== 0 || x < constraint.min || x > constraint.max)) {
        throw new Error(`${name} must only consist of integers which are within the range of ${constraint.min} and ${constraint.max}`);
      }
    }, "validateData");
    validateData("seconds", this.seconds, { min: 0, max: 59 });
    validateData("minutes", this.minutes, { min: 0, max: 59 });
    validateData("hours", this.hours, { min: 0, max: 23 });
    validateData("days", this.days, { min: 1, max: 31 });
    validateData("months", this.months, { min: 0, max: 11 });
    validateData("weekdays", this.weekdays, { min: 0, max: 6 });
    this.reversed = {
      seconds: this.seconds.map((x) => x).reverse(),
      minutes: this.minutes.map((x) => x).reverse(),
      hours: this.hours.map((x) => x).reverse(),
      days: this.days.map((x) => x).reverse(),
      months: this.months.map((x) => x).reverse(),
      weekdays: this.weekdays.map((x) => x).reverse()
    };
  }
  /**
   * Find the next or previous hour, starting from the given start hour that matches the hour constraint.
   * startHour itself might also be allowed.
   */
  findAllowedHour(dir, startHour) {
    return dir === "next" ? this.hours.find((x) => x >= startHour) : this.reversed.hours.find((x) => x <= startHour);
  }
  /**
   * Find the next or previous minute, starting from the given start minute that matches the minute constraint.
   * startMinute itself might also be allowed.
   */
  findAllowedMinute(dir, startMinute) {
    return dir === "next" ? this.minutes.find((x) => x >= startMinute) : this.reversed.minutes.find((x) => x <= startMinute);
  }
  /**
   * Find the next or previous second, starting from the given start second that matches the second constraint.
   * startSecond itself IS NOT allowed.
   */
  findAllowedSecond(dir, startSecond) {
    return dir === "next" ? this.seconds.find((x) => x > startSecond) : this.reversed.seconds.find((x) => x < startSecond);
  }
  /**
   * Find the next or previous time, starting from the given start time that matches the hour, minute
   * and second constraints. startTime itself might also be allowed.
   */
  findAllowedTime(dir, startTime) {
    let hour = this.findAllowedHour(dir, startTime.hour);
    if (hour !== void 0) {
      if (hour === startTime.hour) {
        let minute = this.findAllowedMinute(dir, startTime.minute);
        if (minute !== void 0) {
          if (minute === startTime.minute) {
            const second = this.findAllowedSecond(dir, startTime.second);
            if (second !== void 0) {
              return { hour, minute, second };
            }
            minute = this.findAllowedMinute(dir, dir === "next" ? startTime.minute + 1 : startTime.minute - 1);
            if (minute !== void 0) {
              return {
                hour,
                minute,
                second: dir === "next" ? this.seconds[0] : this.reversed.seconds[0]
              };
            }
          } else {
            return {
              hour,
              minute,
              second: dir === "next" ? this.seconds[0] : this.reversed.seconds[0]
            };
          }
        }
        hour = this.findAllowedHour(dir, dir === "next" ? startTime.hour + 1 : startTime.hour - 1);
        if (hour !== void 0) {
          return {
            hour,
            minute: dir === "next" ? this.minutes[0] : this.reversed.minutes[0],
            second: dir === "next" ? this.seconds[0] : this.reversed.seconds[0]
          };
        }
      } else {
        return {
          hour,
          minute: dir === "next" ? this.minutes[0] : this.reversed.minutes[0],
          second: dir === "next" ? this.seconds[0] : this.reversed.seconds[0]
        };
      }
    }
    return void 0;
  }
  /**
   * Find the next or previous day in the given month, starting from the given startDay
   * that matches either the day or the weekday constraint. startDay itself might also be allowed.
   */
  findAllowedDayInMonth(dir, year, month, startDay) {
    var _a, _b;
    if (startDay < 1)
      throw new Error("startDay must not be smaller than 1.");
    const daysInMonth = getDaysInMonth(year, month);
    const daysRestricted = this.days.length !== 31;
    const weekdaysRestricted = this.weekdays.length !== 7;
    if (!daysRestricted && !weekdaysRestricted) {
      if (startDay > daysInMonth) {
        return dir === "next" ? void 0 : daysInMonth;
      }
      return startDay;
    }
    let allowedDayByDays;
    if (daysRestricted) {
      allowedDayByDays = dir === "next" ? this.days.find((x) => x >= startDay) : this.reversed.days.find((x) => x <= startDay);
      if (allowedDayByDays !== void 0 && allowedDayByDays > daysInMonth) {
        allowedDayByDays = void 0;
      }
    }
    let allowedDayByWeekdays;
    if (weekdaysRestricted) {
      const startWeekday = new Date(year, month, startDay).getDay();
      const nearestAllowedWeekday = dir === "next" ? (_a = this.weekdays.find((x) => x >= startWeekday)) !== null && _a !== void 0 ? _a : this.weekdays[0] : (_b = this.reversed.weekdays.find((x) => x <= startWeekday)) !== null && _b !== void 0 ? _b : this.reversed.weekdays[0];
      if (nearestAllowedWeekday !== void 0) {
        const daysBetweenWeekdays = dir === "next" ? getDaysBetweenWeekdays(startWeekday, nearestAllowedWeekday) : getDaysBetweenWeekdays(nearestAllowedWeekday, startWeekday);
        allowedDayByWeekdays = dir === "next" ? startDay + daysBetweenWeekdays : startDay - daysBetweenWeekdays;
        if (allowedDayByWeekdays > daysInMonth || allowedDayByWeekdays < 1) {
          allowedDayByWeekdays = void 0;
        }
      }
    }
    if (allowedDayByDays !== void 0 && allowedDayByWeekdays !== void 0) {
      return dir === "next" ? Math.min(allowedDayByDays, allowedDayByWeekdays) : Math.max(allowedDayByDays, allowedDayByWeekdays);
    }
    if (allowedDayByDays !== void 0) {
      return allowedDayByDays;
    }
    if (allowedDayByWeekdays !== void 0) {
      return allowedDayByWeekdays;
    }
    return void 0;
  }
  /** Gets the next date starting from the given start date or now. */
  getNextDate(startDate = /* @__PURE__ */ new Date()) {
    const startDateElements = extractDateElements(startDate);
    let minYear = startDateElements.year;
    let startIndexMonth = this.months.findIndex((x) => x >= startDateElements.month);
    if (startIndexMonth === -1) {
      startIndexMonth = 0;
      minYear++;
    }
    const maxIterations = this.months.length * 5;
    for (let i = 0; i < maxIterations; i++) {
      const year = minYear + Math.floor((startIndexMonth + i) / this.months.length);
      const month = this.months[(startIndexMonth + i) % this.months.length];
      const isStartMonth = year === startDateElements.year && month === startDateElements.month;
      let day = this.findAllowedDayInMonth("next", year, month, isStartMonth ? startDateElements.day : 1);
      let isStartDay = isStartMonth && day === startDateElements.day;
      if (day !== void 0 && isStartDay) {
        const nextTime = this.findAllowedTime("next", startDateElements);
        if (nextTime !== void 0) {
          return new Date(year, month, day, nextTime.hour, nextTime.minute, nextTime.second);
        }
        day = this.findAllowedDayInMonth("next", year, month, day + 1);
        isStartDay = false;
      }
      if (day !== void 0 && !isStartDay) {
        return new Date(year, month, day, this.hours[0], this.minutes[0], this.seconds[0]);
      }
    }
    throw new Error("No valid next date was found.");
  }
  /** Gets the specified amount of future dates starting from the given start date or now. */
  getNextDates(amount, startDate) {
    const dates = [];
    let nextDate;
    for (let i = 0; i < amount; i++) {
      nextDate = this.getNextDate(nextDate !== null && nextDate !== void 0 ? nextDate : startDate);
      dates.push(nextDate);
    }
    return dates;
  }
  /**
   * Get an ES6 compatible iterator which iterates over the next dates starting from startDate or now.
   * The iterator runs until the optional endDate is reached or forever.
   */
  *getNextDatesIterator(startDate, endDate) {
    let nextDate;
    while (true) {
      nextDate = this.getNextDate(nextDate !== null && nextDate !== void 0 ? nextDate : startDate);
      if (endDate && endDate.getTime() < nextDate.getTime()) {
        return;
      }
      yield nextDate;
    }
  }
  /** Gets the previous date starting from the given start date or now. */
  getPrevDate(startDate = /* @__PURE__ */ new Date()) {
    const startDateElements = extractDateElements(startDate);
    let maxYear = startDateElements.year;
    let startIndexMonth = this.reversed.months.findIndex((x) => x <= startDateElements.month);
    if (startIndexMonth === -1) {
      startIndexMonth = 0;
      maxYear--;
    }
    const maxIterations = this.reversed.months.length * 5;
    for (let i = 0; i < maxIterations; i++) {
      const year = maxYear - Math.floor((startIndexMonth + i) / this.reversed.months.length);
      const month = this.reversed.months[(startIndexMonth + i) % this.reversed.months.length];
      const isStartMonth = year === startDateElements.year && month === startDateElements.month;
      let day = this.findAllowedDayInMonth("prev", year, month, isStartMonth ? startDateElements.day : (
        // Start searching from the last day of the month.
        getDaysInMonth(year, month)
      ));
      let isStartDay = isStartMonth && day === startDateElements.day;
      if (day !== void 0 && isStartDay) {
        const prevTime = this.findAllowedTime("prev", startDateElements);
        if (prevTime !== void 0) {
          return new Date(year, month, day, prevTime.hour, prevTime.minute, prevTime.second);
        }
        if (day > 1) {
          day = this.findAllowedDayInMonth("prev", year, month, day - 1);
          isStartDay = false;
        }
      }
      if (day !== void 0 && !isStartDay) {
        return new Date(year, month, day, this.reversed.hours[0], this.reversed.minutes[0], this.reversed.seconds[0]);
      }
    }
    throw new Error("No valid previous date was found.");
  }
  /** Gets the specified amount of previous dates starting from the given start date or now. */
  getPrevDates(amount, startDate) {
    const dates = [];
    let prevDate;
    for (let i = 0; i < amount; i++) {
      prevDate = this.getPrevDate(prevDate !== null && prevDate !== void 0 ? prevDate : startDate);
      dates.push(prevDate);
    }
    return dates;
  }
  /**
   * Get an ES6 compatible iterator which iterates over the previous dates starting from startDate or now.
   * The iterator runs until the optional endDate is reached or forever.
   */
  *getPrevDatesIterator(startDate, endDate) {
    let prevDate;
    while (true) {
      prevDate = this.getPrevDate(prevDate !== null && prevDate !== void 0 ? prevDate : startDate);
      if (endDate && endDate.getTime() > prevDate.getTime()) {
        return;
      }
      yield prevDate;
    }
  }
  /** Returns true when there is a cron date at the given date. */
  matchDate(date) {
    const { second, minute, hour, day, month, weekday } = extractDateElements(date);
    if (this.seconds.indexOf(second) === -1 || this.minutes.indexOf(minute) === -1 || this.hours.indexOf(hour) === -1 || this.months.indexOf(month) === -1) {
      return false;
    }
    if (this.days.length !== 31 && this.weekdays.length !== 7) {
      return this.days.indexOf(day) !== -1 || this.weekdays.indexOf(weekday) !== -1;
    }
    return this.days.indexOf(day) !== -1 && this.weekdays.indexOf(weekday) !== -1;
  }
};

// node_modules/cron-schedule/dist/cron-parser.js
var secondConstraint = {
  min: 0,
  max: 59
};
var minuteConstraint = {
  min: 0,
  max: 59
};
var hourConstraint = {
  min: 0,
  max: 23
};
var dayConstraint = {
  min: 1,
  max: 31
};
var monthConstraint = {
  min: 1,
  max: 12,
  aliases: {
    jan: "1",
    feb: "2",
    mar: "3",
    apr: "4",
    may: "5",
    jun: "6",
    jul: "7",
    aug: "8",
    sep: "9",
    oct: "10",
    nov: "11",
    dec: "12"
  }
};
var weekdayConstraint = {
  min: 0,
  max: 7,
  aliases: {
    mon: "1",
    tue: "2",
    wed: "3",
    thu: "4",
    fri: "5",
    sat: "6",
    sun: "7"
  }
};
var timeNicknames = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@hourly": "0 * * * *",
  "@minutely": "* * * * *"
};
function parseElement(element, constraint) {
  const result = /* @__PURE__ */ new Set();
  if (element === "*") {
    for (let i = constraint.min; i <= constraint.max; i = i + 1) {
      result.add(i);
    }
    return result;
  }
  const listElements = element.split(",");
  if (listElements.length > 1) {
    for (const listElement of listElements) {
      const parsedListElement = parseElement(listElement, constraint);
      for (const x of parsedListElement) {
        result.add(x);
      }
    }
    return result;
  }
  const parseSingleElement = /* @__PURE__ */ __name((singleElement) => {
    var _a, _b;
    singleElement = (_b = (_a = constraint.aliases) === null || _a === void 0 ? void 0 : _a[singleElement.toLowerCase()]) !== null && _b !== void 0 ? _b : singleElement;
    const parsedElement = Number.parseInt(singleElement, 10);
    if (Number.isNaN(parsedElement)) {
      throw new Error(`Failed to parse ${element}: ${singleElement} is NaN.`);
    }
    if (parsedElement < constraint.min || parsedElement > constraint.max) {
      throw new Error(`Failed to parse ${element}: ${singleElement} is outside of constraint range of ${constraint.min} - ${constraint.max}.`);
    }
    return parsedElement;
  }, "parseSingleElement");
  const rangeSegments = /^(([0-9a-zA-Z]+)-([0-9a-zA-Z]+)|\*)(\/([0-9]+))?$/.exec(element);
  if (rangeSegments === null) {
    result.add(parseSingleElement(element));
    return result;
  }
  let parsedStart = rangeSegments[1] === "*" ? constraint.min : parseSingleElement(rangeSegments[2]);
  const parsedEnd = rangeSegments[1] === "*" ? constraint.max : parseSingleElement(rangeSegments[3]);
  if (constraint === weekdayConstraint && parsedStart === 7 && // this check ensures that sun-sun is not incorrectly parsed as [0,1,2,3,4,5,6]
  parsedEnd !== 7) {
    parsedStart = 0;
  }
  if (parsedStart > parsedEnd) {
    throw new Error(`Failed to parse ${element}: Invalid range (start: ${parsedStart}, end: ${parsedEnd}).`);
  }
  const step = rangeSegments[5];
  let parsedStep = 1;
  if (step !== void 0) {
    parsedStep = Number.parseInt(step, 10);
    if (Number.isNaN(parsedStep)) {
      throw new Error(`Failed to parse step: ${step} is NaN.`);
    }
    if (parsedStep < 1) {
      throw new Error(`Failed to parse step: Expected ${step} to be greater than 0.`);
    }
  }
  for (let i = parsedStart; i <= parsedEnd; i = i + parsedStep) {
    result.add(i);
  }
  return result;
}
__name(parseElement, "parseElement");
function parseCronExpression(cronExpression) {
  var _a;
  if (typeof cronExpression !== "string") {
    throw new TypeError("Invalid cron expression: must be of type string.");
  }
  cronExpression = (_a = timeNicknames[cronExpression.toLowerCase()]) !== null && _a !== void 0 ? _a : cronExpression;
  const elements = cronExpression.split(" ").filter((elem) => elem.length > 0);
  if (elements.length < 5 || elements.length > 6) {
    throw new Error("Invalid cron expression: expected 5 or 6 elements.");
  }
  const rawSeconds = elements.length === 6 ? elements[0] : "0";
  const rawMinutes = elements.length === 6 ? elements[1] : elements[0];
  const rawHours = elements.length === 6 ? elements[2] : elements[1];
  const rawDays = elements.length === 6 ? elements[3] : elements[2];
  const rawMonths = elements.length === 6 ? elements[4] : elements[3];
  const rawWeekdays = elements.length === 6 ? elements[5] : elements[4];
  return new Cron({
    seconds: parseElement(rawSeconds, secondConstraint),
    minutes: parseElement(rawMinutes, minuteConstraint),
    hours: parseElement(rawHours, hourConstraint),
    days: parseElement(rawDays, dayConstraint),
    // months in cron are indexed by 1, but Cron expects indexes by 0, so we need to reduce all set values by one.
    months: new Set(Array.from(parseElement(rawMonths, monthConstraint)).map((x) => x - 1)),
    weekdays: new Set(Array.from(parseElement(rawWeekdays, weekdayConstraint)).map((x) => x % 7))
  });
}
__name(parseCronExpression, "parseCronExpression");

// node_modules/agents/dist/scheduler-CQ1aOw8V.js
function validateTimezone(timezone) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`Invalid timezone "${timezone}"`);
  }
}
__name(validateTimezone, "validateTimezone");
function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error(`Invalid schedule time "${value}"; expected HH:mm`);
  return {
    hour: Number(match[1]),
    minute: Number(match[2])
  };
}
__name(parseTime, "parseTime");
var declaredScheduleDayNumbers = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6
};
function parseDeclaredSchedule(rawSchedule, taskTimezone, defaultTimezone) {
  const result = tryParseDeclaredSchedule(rawSchedule, taskTimezone, defaultTimezone);
  if (!result.ok) throw new Error(result.error);
  return result.schedule;
}
__name(parseDeclaredSchedule, "parseDeclaredSchedule");
function tryParseDeclaredSchedule(rawSchedule, taskTimezone, defaultTimezone) {
  try {
    return {
      ok: true,
      schedule: parseDeclaredScheduleUnchecked(rawSchedule, taskTimezone, defaultTimezone)
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
__name(tryParseDeclaredSchedule, "tryParseDeclaredSchedule");
function parseDeclaredScheduleUnchecked(rawSchedule, taskTimezone, defaultTimezone) {
  const trimmed = rawSchedule.trim().replace(/\s+/g, " ").toLowerCase();
  const inlineTimezoneMatch = /^(.*) in ([A-Za-z_][A-Za-z0-9_+\-/]*)$/.exec(trimmed);
  const schedule = inlineTimezoneMatch?.[1] ?? trimmed;
  const inlineTimezone = inlineTimezoneMatch?.[2];
  if (inlineTimezone && taskTimezone && validateTimezone(inlineTimezone) !== validateTimezone(taskTimezone)) throw new Error(`Schedule timezone "${inlineTimezone}" does not match task timezone "${taskTimezone}"`);
  const intervalMatch = /^every ([1-9]\d*) (minute|minutes|hour|hours)$/.exec(schedule);
  if (intervalMatch) {
    if (inlineTimezone || taskTimezone) throw new Error("Interval schedules cannot specify a timezone");
    const count = Number(intervalMatch[1]);
    const unit = intervalMatch[2];
    if (count === 1 && unit.endsWith("s")) throw new Error(`Use singular unit for "${rawSchedule}"`);
    if (count !== 1 && !unit.endsWith("s")) throw new Error(`Use plural unit for "${rawSchedule}"`);
    return {
      kind: "interval",
      intervalMs: count * (unit.startsWith("hour") ? 60 * 6e4 : 6e4),
      normalizedSchedule: `every ${count} ${unit}`
    };
  }
  const timezone = inlineTimezone ?? taskTimezone ?? defaultTimezone;
  if (!timezone) throw new Error(`Wall-clock schedule "${rawSchedule}" requires a timezone`);
  const resolvedTimezone = validateTimezone(timezone);
  const dailyMatch = /^every day at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (dailyMatch) {
    const { hour, minute } = parseTime(dailyMatch[1]);
    return {
      kind: "wall-clock",
      normalizedSchedule: `every day at ${dailyMatch[1]}`,
      timezone: resolvedTimezone,
      hour,
      minute,
      days: "daily"
    };
  }
  const weekdayMatch = /^every weekday at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (weekdayMatch) {
    const { hour, minute } = parseTime(weekdayMatch[1]);
    return {
      kind: "wall-clock",
      normalizedSchedule: `every weekday at ${weekdayMatch[1]}`,
      timezone: resolvedTimezone,
      hour,
      minute,
      days: "weekday"
    };
  }
  const weeklyMatch = /^every week on ([a-z,\s]+) at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (weeklyMatch) {
    const seen = /* @__PURE__ */ new Set();
    const days = weeklyMatch[1].split(",").map((day) => {
      const normalized = day.trim();
      const dayNumber = declaredScheduleDayNumbers[normalized];
      if (dayNumber === void 0) throw new Error(`Invalid schedule day "${normalized}"`);
      if (seen.has(dayNumber)) throw new Error(`Duplicate schedule day "${normalized}"`);
      seen.add(dayNumber);
      return dayNumber;
    });
    if (days.length === 0) throw new Error("Weekly schedule requires at least one day");
    const { hour, minute } = parseTime(weeklyMatch[2]);
    return {
      kind: "wall-clock",
      normalizedSchedule: `every week on ${weeklyMatch[1].split(",").map((day) => day.trim()).join(",")} at ${weeklyMatch[2]}`,
      timezone: resolvedTimezone,
      hour,
      minute,
      days
    };
  }
  throw new Error(`Unsupported schedule DSL "${rawSchedule}"`);
}
__name(parseDeclaredScheduleUnchecked, "parseDeclaredScheduleUnchecked");
var zonedPartsFormatters = /* @__PURE__ */ new Map();
function getZonedPartsFormatter(timezone) {
  let formatter = zonedPartsFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      calendar: "iso8601",
      numberingSystem: "latn",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    zonedPartsFormatters.set(timezone, formatter);
  }
  return formatter;
}
__name(getZonedPartsFormatter, "getZonedPartsFormatter");
function getZonedParts(date, timezone) {
  const parts = getZonedPartsFormatter(timezone).formatToParts(date);
  const part = /* @__PURE__ */ __name((type) => parts.find((entry) => entry.type === type)?.value ?? "", "part");
  return {
    year: Number(part("year")),
    month: Number(part("month")),
    day: Number(part("day")),
    hour: Number(part("hour")),
    minute: Number(part("minute")),
    second: Number(part("second")),
    weekday: [
      "Sun",
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat"
    ].indexOf(part("weekday"))
  };
}
__name(getZonedParts, "getZonedParts");
function compareLocalParts(left, right) {
  for (const field of [
    "year",
    "month",
    "day",
    "hour",
    "minute"
  ]) {
    const diff = left[field] - right[field];
    if (diff !== 0) return diff;
  }
  return 0;
}
__name(compareLocalParts, "compareLocalParts");
function findZonedInstant(target, timezone) {
  const approximate = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
  const start = approximate - 840 * 6e4;
  const end = approximate + 840 * 6e4;
  for (let time = start; time <= end; time += 6e4) {
    const candidate = new Date(time);
    if (compareLocalParts(getZonedParts(candidate, timezone), target) === 0) return candidate;
  }
  for (let time = start; time <= end; time += 6e4) {
    const candidate = new Date(time);
    if (compareLocalParts(getZonedParts(candidate, timezone), target) > 0) return candidate;
  }
  throw new Error(`Unable to resolve local time in timezone "${timezone}"`);
}
__name(findZonedInstant, "findZonedInstant");
function addLocalDays(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate()
  };
}
__name(addLocalDays, "addLocalDays");
function isAllowedWallClockDay(weekday, days) {
  if (days.days === "daily") return true;
  if (days.days === "weekday") return weekday >= 1 && weekday <= 5;
  return days.days.includes(weekday);
}
__name(isAllowedWallClockDay, "isAllowedWallClockDay");
function nextDeclaredScheduleTime(schedule, now, previousScheduledFor) {
  if (schedule.kind === "interval") {
    let next = previousScheduledFor === void 0 ? now.getTime() + schedule.intervalMs : previousScheduledFor + schedule.intervalMs;
    while (next <= now.getTime()) next += schedule.intervalMs;
    return new Date(next);
  }
  const nowParts = getZonedParts(now, schedule.timezone);
  for (let offset = 0; offset < 370; offset++) {
    const candidate = findZonedInstant({
      ...addLocalDays(nowParts, offset),
      hour: schedule.hour,
      minute: schedule.minute
    }, schedule.timezone);
    const weekday = getZonedParts(candidate, schedule.timezone).weekday;
    if (!isAllowedWallClockDay(weekday, schedule)) continue;
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error("Unable to compute next scheduled task occurrence");
}
__name(nextDeclaredScheduleTime, "nextDeclaredScheduleTime");
var DECLARED_JOB_FN = "declared";
var LEGACY_DECLARED_CALLBACK = "_runDeclaredScheduledTask";
var LEGACY_DECLARED_TABLE = "cf_think_scheduled_tasks";
var LEGACY_DECLARED_GROUP = "think";
var LEGACY_NEXT_RUN_KEY = "cf_agents:declared_schedules_legacy_next";
var NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
var DEFAULT_GROUP = "";
function isDeclaredJob(job) {
  const payload = job.payload;
  return job.fn === "declared" && typeof payload === "object" && payload !== null && typeof payload.declared?.name === "string" && typeof payload.declared.scheduledFor === "number";
}
__name(isDeclaredJob, "isDeclaredJob");
function groupOf(job) {
  return job.payload.declared.group ?? DEFAULT_GROUP;
}
__name(groupOf, "groupOf");
function jobId(group, name) {
  return group === DEFAULT_GROUP ? `declared:${name}` : `declared:${group}:${name}`;
}
__name(jobId, "jobId");
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value;
  return `{${Object.keys(record).filter((key) => record[key] !== void 0).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}
__name(stableStringify, "stableStringify");
function sameTiming(left, right) {
  return stableStringify({
    schedule: left.schedule,
    retry: left.retry
  }) === stableStringify({
    schedule: right.schedule,
    retry: right.retry
  });
}
__name(sameTiming, "sameTiming");
var _config = /* @__PURE__ */ new WeakMap();
var _declarations = /* @__PURE__ */ new WeakMap();
var _reconciling = /* @__PURE__ */ new WeakMap();
var _calls = /* @__PURE__ */ new WeakMap();
var _accepted = /* @__PURE__ */ new WeakMap();
var _DeclaredScheduleSet_brand = /* @__PURE__ */ new WeakSet();
var DeclaredScheduleSet = class {
  static {
    __name(this, "DeclaredScheduleSet");
  }
  constructor(config) {
    _classPrivateMethodInitSpec(this, _DeclaredScheduleSet_brand);
    _classPrivateFieldInitSpec(this, _config, void 0);
    _classPrivateFieldInitSpec(this, _declarations, /* @__PURE__ */ new Map());
    _classPrivateFieldInitSpec(this, _reconciling, Promise.resolve());
    _classPrivateFieldInitSpec(this, _calls, 0);
    _classPrivateFieldInitSpec(this, _accepted, /* @__PURE__ */ new Map());
    _classPrivateFieldSet2(_config, this, config);
  }
  /** Read the declaration, make it the group's, then reconcile jobs to it. */
  declare(source, options = {}) {
    var _this$calls;
    const group = options.group ?? DEFAULT_GROUP;
    if (group !== DEFAULT_GROUP && !NAME_PATTERN.test(group)) return Promise.reject(/* @__PURE__ */ new Error(`Invalid declared schedule group "${group}"; use letters, numbers, "_" or "-"`));
    const call = _classPrivateFieldSet2(_calls, this, (_this$calls = _classPrivateFieldGet2(_calls, this), ++_this$calls));
    return _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).ready().then(() => {
      const reconcile = _classPrivateFieldGet2(_reconciling, this).then(() => _assertClassBrand(_DeclaredScheduleSet_brand, this, _reconcile).call(this, group, {
        source,
        options
      }, call));
      _classPrivateFieldSet2(_reconciling, this, reconcile.catch(() => {
      }));
      return reconcile;
    });
  }
  /** Armed declared schedules, by next occurrence. */
  list() {
    const infos = [];
    for (const job of _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).jobs.list()) {
      if (!isDeclaredJob(job)) continue;
      const { name, group, schedule, scheduledFor } = job.payload.declared;
      infos.push({
        name,
        ...group !== void 0 && { group },
        schedule: schedule.normalizedSchedule,
        scheduleKind: schedule.kind,
        ...schedule.kind === "wall-clock" && { timezone: schedule.timezone },
        nextRunAt: scheduledFor
      });
    }
    return infos.sort((a, b) => a.nextRunAt - b.nextRunAt);
  }
  /**
  * Run one due occurrence. Arming the next one is a same-id push, which
  * supersedes the drive result, so the outcome returned here is unused.
  */
  async run(context) {
    const { job, attempt } = context;
    if (!isDeclaredJob(job)) return void 0;
    const group = groupOf(job);
    const stored = job.payload.declared;
    const declaration = _classPrivateFieldGet2(_declarations, this).get(group);
    if (!declaration) return void 0;
    const entry = (await _assertClassBrand(_DeclaredScheduleSet_brand, this, _read).call(this, declaration)).get(stored.name);
    if (!entry) return void 0;
    if (!sameTiming(stored, entry)) {
      const next = nextDeclaredScheduleTime(entry.schedule, /* @__PURE__ */ new Date());
      await _assertClassBrand(_DeclaredScheduleSet_brand, this, _push).call(this, group, entry, next.getTime());
      return;
    }
    _classPrivateFieldGet2(_config, this).emit(attempt === 1 ? "schedule:execute" : "schedule:retry", {
      callback: stored.name,
      id: job.id,
      attempt
    });
    const { scheduledFor } = stored;
    const occurrenceKey = `${stored.name}:${scheduledFor}`;
    const prefix = declaration.options.idempotencyKeyPrefix ?? (group === DEFAULT_GROUP ? `schedule:${_get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).className}:${_get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).name}` : `schedule-group:${group}:${_get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).className}:${_get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).name}`);
    const runContext = {
      name: stored.name,
      scheduledFor,
      scheduledForDate: new Date(scheduledFor),
      occurrenceKey,
      idempotencyKey: `${prefix}:${occurrenceKey}`,
      schedule: entry.schedule.normalizedSchedule,
      scheduleKind: entry.schedule.kind,
      ...entry.schedule.kind === "wall-clock" && { timezone: entry.schedule.timezone },
      ...entry.metadata !== void 0 && { metadata: entry.metadata }
    };
    await _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).runInHostContext(() => entry.run(runContext));
    await _assertClassBrand(_DeclaredScheduleSet_brand, this, _advance).call(this, job);
  }
  /** A failed occurrence still arms the next one. */
  async runFailed(context, error) {
    const { job } = context;
    if (!isDeclaredJob(job)) return void 0;
    const { name } = job.payload.declared;
    console.error(`Declared schedule "${name}" failed; its next occurrence is still scheduled`, error);
    _classPrivateFieldGet2(_config, this).emit("schedule:error", {
      callback: name,
      id: job.id,
      error: error instanceof Error ? error.message : String(error),
      attempts: job.retry?.maxAttempts ?? _classPrivateFieldGet2(_config, this).retryDefaults.maxAttempts
    });
    try {
      await _classPrivateFieldGet2(_config, this).onError(error);
    } catch {
    }
    await _assertClassBrand(_DeclaredScheduleSet_brand, this, _advance).call(this, job);
  }
  /**
  * Carry Think's former declared-task storage over: keep each task's next
  * occurrence until Think's first `declare()`, delete the old schedule jobs
  * (the root also holds the ones its facets armed), remove the table.
  */
  async migrateLegacy() {
    const lifecycle = _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this));
    const storage = lifecycle.storage;
    const next = /* @__PURE__ */ Object.create(null);
    const armed = /* @__PURE__ */ new Set();
    for (const job of lifecycle.jobs.list()) {
      if (job.fn !== LEGACY_DECLARED_CALLBACK) continue;
      const timing = job.payload;
      const taskId = timing?.payload?.taskId;
      const scheduledFor = timing?.payload?.scheduledFor;
      if (!timing?.owner_path && typeof taskId === "string") next[taskId] = typeof scheduledFor === "number" ? scheduledFor : job.time;
      if (timing?.owner_path && !armed.has(timing.owner_path)) {
        armed.add(timing.owner_path);
        await armFacetWake(lifecycle, {
          key: timing.owner_path_key ?? timing.owner_path,
          data: timing.owner_path
        }, Date.now());
      }
      await lifecycle.jobs.cancel(job.id);
    }
    const hasLegacyTable = hasTable(storage.sql, LEGACY_DECLARED_TABLE);
    let legacyRows = 0;
    if (hasLegacyTable) {
      const rows = storage.sql.exec(`SELECT task_id, next_run_at FROM ${LEGACY_DECLARED_TABLE}`).toArray();
      legacyRows = rows.length;
      for (const row of rows) if (typeof row.next_run_at === "number") next[row.task_id] = row.next_run_at;
    }
    if (Object.keys(next).length > 0) await storage.put(LEGACY_NEXT_RUN_KEY, { ...next });
    if (hasLegacyTable && (legacyRows > 0 || !storedAsFacet(storage.kv))) removeReleaseTable(storage, LEGACY_DECLARED_TABLE);
  }
};
function _get_lifecycle() {
  return _classPrivateFieldGet2(_config, this).lifecycle();
}
__name(_get_lifecycle, "_get_lifecycle");
async function _reconcile(group, candidate, call) {
  if ((_classPrivateFieldGet2(_accepted, this).get(group) ?? 0) > call) return;
  let declared;
  try {
    declared = await _assertClassBrand(_DeclaredScheduleSet_brand, this, _read).call(this, candidate);
  } catch (error) {
    if (!_classPrivateFieldGet2(_declarations, this).has(group)) _classPrivateFieldGet2(_declarations, this).set(group, candidate);
    throw error;
  }
  _classPrivateFieldGet2(_declarations, this).set(group, candidate);
  _classPrivateFieldGet2(_accepted, this).set(group, call);
  const jobs = _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).jobs;
  const legacyNext = group === LEGACY_DECLARED_GROUP ? await _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).storage.get(LEGACY_NEXT_RUN_KEY) : void 0;
  const now = /* @__PURE__ */ new Date();
  for (const entry of declared.values()) {
    const existing = jobs.get(jobId(group, entry.name));
    if (existing && isDeclaredJob(existing) && sameTiming(existing.payload.declared, entry)) {
      if (!_assertClassBrand(_DeclaredScheduleSet_brand, this, _samePolicy).call(this, existing, entry)) await _assertClassBrand(_DeclaredScheduleSet_brand, this, _push).call(this, group, entry, existing.payload.declared.scheduledFor, existing.time);
      continue;
    }
    const carried = legacyNext && Object.hasOwn(legacyNext, entry.name) ? legacyNext[entry.name] : void 0;
    await _assertClassBrand(_DeclaredScheduleSet_brand, this, _push).call(this, group, entry, carried ?? nextDeclaredScheduleTime(entry.schedule, now).getTime());
  }
  for (const job of jobs.list()) if (isDeclaredJob(job) && groupOf(job) === group && !declared.has(job.payload.declared.name)) await jobs.cancel(job.id);
  if (legacyNext) await _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).storage.delete(LEGACY_NEXT_RUN_KEY);
  await jobs.rearm();
}
__name(_reconcile, "_reconcile");
async function _advance(job) {
  const current = _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).jobs.get(job.id);
  if (!current || stableStringify(current.payload) !== stableStringify(job.payload)) return;
  const stored = job.payload.declared;
  const next = nextDeclaredScheduleTime(stored.schedule, /* @__PURE__ */ new Date(), stored.scheduledFor).getTime();
  await _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).jobs.push({
    id: job.id,
    fn: DECLARED_JOB_FN,
    time: next,
    payload: { declared: {
      ...stored,
      scheduledFor: next
    } },
    retry: job.retry,
    singleflight: true,
    hungTimeoutSeconds: _classPrivateFieldGet2(_config, this).hungTimeoutSeconds
  });
}
__name(_advance, "_advance");
function _retryFor(entry) {
  return resolveRetryConfig(entry.retry, _classPrivateFieldGet2(_config, this).retryDefaults);
}
__name(_retryFor, "_retryFor");
function _samePolicy(job, entry) {
  return stableStringify(job.retry) === stableStringify(_assertClassBrand(_DeclaredScheduleSet_brand, this, _retryFor).call(this, entry));
}
__name(_samePolicy, "_samePolicy");
async function _push(group, entry, scheduledFor, time = scheduledFor) {
  await _get_lifecycle.call(_assertClassBrand(_DeclaredScheduleSet_brand, this)).jobs.push({
    id: jobId(group, entry.name),
    fn: DECLARED_JOB_FN,
    time,
    payload: { declared: {
      name: entry.name,
      ...group !== DEFAULT_GROUP && { group },
      schedule: entry.schedule,
      ...entry.retry !== void 0 && { retry: entry.retry },
      scheduledFor
    } },
    retry: _assertClassBrand(_DeclaredScheduleSet_brand, this, _retryFor).call(this, entry),
    singleflight: true,
    hungTimeoutSeconds: _classPrivateFieldGet2(_config, this).hungTimeoutSeconds
  });
}
__name(_push, "_push");
async function _read({ source, options }) {
  const schedules = typeof source === "function" ? await source() : source;
  const rawDefault = options.defaultTimezone;
  const defaultTimezone = typeof rawDefault === "function" ? await rawDefault() : rawDefault;
  const resolvedDefault = defaultTimezone === void 0 ? void 0 : validateTimezone(defaultTimezone);
  const normalized = /* @__PURE__ */ new Map();
  for (const [name, entry] of Object.entries(schedules)) {
    if (!NAME_PATTERN.test(name)) throw new Error(`Invalid declared schedule name "${name}"; use letters, numbers, "_" or "-"`);
    if (typeof entry.run !== "function") throw new Error(`Declared schedule "${name}" has no run function`);
    if (entry.retry) validateRetryOptions(entry.retry, _classPrivateFieldGet2(_config, this).retryDefaults);
    normalized.set(name, {
      name,
      schedule: parseDeclaredSchedule(entry.schedule, entry.timezone, resolvedDefault),
      ...entry.retry !== void 0 && { retry: entry.retry },
      ...entry.metadata !== void 0 && { metadata: entry.metadata },
      run: entry.run
    });
  }
  return normalized;
}
__name(_read, "_read");
var MAX_INTERVAL_SECONDS = 720 * 60 * 60;
function isRecurring(timing) {
  return timing.type === "cron" || timing.type === "interval";
}
__name(isRecurring, "isRecurring");
function nextCronTimeMs(cron, nowMs) {
  return parseCronExpression(cron).getNextDate(new Date(nowMs)).getTime();
}
__name(nextCronTimeMs, "nextCronTimeMs");
function parseWhen(when, nowMs, callback) {
  if (when instanceof Date) return {
    type: "scheduled",
    time: Math.floor(when.getTime() / 1e3)
  };
  if (typeof when === "number") return {
    type: "delayed",
    time: Math.floor((nowMs + when * 1e3) / 1e3),
    delayInSeconds: when
  };
  if (typeof when === "string") return {
    type: "cron",
    time: Math.floor(nextCronTimeMs(when, nowMs) / 1e3),
    cron: when
  };
  throw new Error(`Invalid schedule type: ${JSON.stringify(when)}(${typeof when}) trying to schedule ${callback}`);
}
__name(parseWhen, "parseWhen");
function validateIntervalSeconds(intervalSeconds) {
  if (typeof intervalSeconds !== "number" || intervalSeconds <= 0) throw new Error("intervalSeconds must be a positive number");
  if (intervalSeconds > 2592e3) throw new Error(`intervalSeconds cannot exceed ${MAX_INTERVAL_SECONDS} seconds (30 days)`);
}
__name(validateIntervalSeconds, "validateIntervalSeconds");
function parseInterval(intervalSeconds, nowMs) {
  validateIntervalSeconds(intervalSeconds);
  return {
    type: "interval",
    time: Math.floor((nowMs + intervalSeconds * 1e3) / 1e3),
    intervalSeconds
  };
}
__name(parseInterval, "parseInterval");
var schedulerCallbackResolvers = /* @__PURE__ */ new WeakMap();
var SCHEDULE_SCHEMA_VERSION_KEY = "cf_agents:schedules_schema_version";
var CURRENT_SCHEDULE_SCHEMA_VERSION = 3;
var LEGACY_RECOVERY_LOOP_CALLBACKS = /* @__PURE__ */ new Set(["_chatRecoveryContinue", "_chatRecoveryRetry"]);
var RETIRED_HANDOVER_CALLBACKS = /* @__PURE__ */ new Set(["_cfDetachedReconcileTick"]);
var HANDOVER_RETRY_MS = 3e4;
var DEFAULT_RETRY = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 3e3
};
function isSchedulerJobPayload(value) {
  return typeof value === "object" && value !== null && typeof value.type === "string";
}
__name(isSchedulerJobPayload, "isSchedulerJobPayload");
var declaredScheduleSetOf;
var _handlers = /* @__PURE__ */ new WeakMap();
var _retryDefaults = /* @__PURE__ */ new WeakMap();
var _hungScheduleTimeoutSeconds = /* @__PURE__ */ new WeakMap();
var _onError = /* @__PURE__ */ new WeakMap();
var _warnedStartupCallbacks = /* @__PURE__ */ new WeakMap();
var _declared = /* @__PURE__ */ new WeakMap();
var _Scheduler_brand = /* @__PURE__ */ new WeakSet();
var Scheduler = class extends LifecycleCapability {
  static {
    __name(this, "Scheduler");
  }
  /**
  * Create a persistent Scheduler.
  *
  * @param options - Registered callbacks plus optional retry,
  * hung-interval, and error policy. Registering `callbacks` types
  * {@link set} and {@link every} against the map — names and
  * payloads are checked where the handlers are declared and where they are
  * scheduled. Names outside the map are rejected unless a composition-root
  * resolver supplies them — the internal aperture behind `Agent`'s
  * name-based scheduling API.
  */
  constructor(options = {}) {
    super("scheduler");
    _classPrivateMethodInitSpec(this, _Scheduler_brand);
    _classPrivateFieldInitSpec(this, _handlers, void 0);
    _classPrivateFieldInitSpec(this, _retryDefaults, void 0);
    _classPrivateFieldInitSpec(this, _hungScheduleTimeoutSeconds, void 0);
    _classPrivateFieldInitSpec(this, _onError, void 0);
    _classPrivateFieldInitSpec(this, _warnedStartupCallbacks, /* @__PURE__ */ new Set());
    _classPrivateFieldInitSpec(this, _declared, void 0);
    _classPrivateFieldSet2(_handlers, this, options.callbacks ?? {});
    _classPrivateFieldSet2(_retryDefaults, this, resolveRetryConfig(options.retry, DEFAULT_RETRY));
    _classPrivateFieldSet2(_hungScheduleTimeoutSeconds, this, options.hungScheduleTimeoutSeconds ?? 30);
    _classPrivateFieldSet2(_onError, this, options.onError);
    _classPrivateFieldSet2(_declared, this, new DeclaredScheduleSet({
      lifecycle: /* @__PURE__ */ __name(() => this.lifecycle, "lifecycle"),
      retryDefaults: _classPrivateFieldGet2(_retryDefaults, this),
      hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
      onError: /* @__PURE__ */ __name(async (error) => {
        await _classPrivateFieldGet2(_onError, this)?.call(this, error);
      }, "onError"),
      emit: /* @__PURE__ */ __name((type, payload) => _assertClassBrand(_Scheduler_brand, this, _emit).call(this, type, payload), "emit")
    }));
  }
  /** Migrate legacy schedule storage into the Lifecycle job queue. */
  async onStart() {
    _classPrivateFieldGet2(_warnedStartupCallbacks, this).clear();
    await _assertClassBrand(_Scheduler_brand, this, _handOverSoon).call(this);
    await this.lifecycle.schema.migrate({
      version: CURRENT_SCHEDULE_SCHEMA_VERSION,
      legacyKey: SCHEDULE_SCHEMA_VERSION_KEY,
      steps: {
        2: () => _assertClassBrand(_Scheduler_brand, this, _migrateLegacyScheduleTable).call(this, this.lifecycle.storage),
        3: () => _classPrivateFieldGet2(_declared, this).migrateLegacy()
      }
    });
  }
  /** Drive one due schedule job dispatched by the Lifecycle event loop. */
  async onJob(context) {
    const { job, attempt } = context;
    if (isDeclaredJob(job)) return _classPrivateFieldGet2(_declared, this).run(context);
    const timing = job.payload;
    if (!isSchedulerJobPayload(timing)) {
      console.error(`Malformed schedule job ${job.id}; dropping it`);
      return;
    }
    if (attempt === 1) _assertClassBrand(_Scheduler_brand, this, _emit).call(this, "schedule:execute", {
      callback: job.fn,
      id: job.id
    });
    else _assertClassBrand(_Scheduler_brand, this, _emit).call(this, "schedule:retry", {
      callback: job.fn,
      id: job.id,
      attempt,
      maxAttempts: resolveRetryConfig(job.retry, _classPrivateFieldGet2(_retryDefaults, this)).maxAttempts
    });
    if (timing.owner_path) return _assertClassBrand(_Scheduler_brand, this, _handOver).call(this, job, timing);
    const handler = _assertClassBrand(_Scheduler_brand, this, _resolveCallback).call(this, job.fn);
    if (!handler) {
      console.error(`callback ${job.fn} not found`);
      return _assertClassBrand(_Scheduler_brand, this, _recurrenceOutcome).call(this, timing);
    }
    const schedule = _assertClassBrand(_Scheduler_brand, this, _jobToSchedule).call(this, job, timing);
    await this.lifecycle.runInHostContext(() => handler(timing.payload, schedule));
    return _assertClassBrand(_Scheduler_brand, this, _recurrenceOutcome).call(this, timing);
  }
  /** Observe one schedule's terminal application failure. */
  async onJobError(context, error) {
    const { job } = context;
    if (isDeclaredJob(job)) return _classPrivateFieldGet2(_declared, this).runFailed(context, error);
    const timing = job.payload;
    if (!isSchedulerJobPayload(timing)) return void 0;
    const { maxAttempts } = resolveRetryConfig(job.retry, _classPrivateFieldGet2(_retryDefaults, this));
    console.error(`error executing callback "${job.fn}" after ${maxAttempts} attempts`, error);
    _assertClassBrand(_Scheduler_brand, this, _emit).call(this, "schedule:error", {
      callback: job.fn,
      id: job.id,
      error: error instanceof Error ? error.message : String(error),
      attempts: maxAttempts
    });
    try {
      await _classPrivateFieldGet2(_onError, this)?.call(this, error);
    } catch {
    }
    return _assertClassBrand(_Scheduler_brand, this, _recurrenceOutcome).call(this, timing);
  }
  /**
  * In a sub-agent: take over a schedule its root held for it, at its own
  * time. When the sub-agent already created the same schedule itself since
  * the upgrade (an `onStart` that schedules again, idempotent or not), the
  * two are one: the earlier time is kept and nothing is added. Schedules
  * handed over are never merged with each other.
  */
  async onRoute(context) {
    const message = context.payload;
    if (message.type !== "adopt") throw new Error("Unknown routed Scheduler message");
    const { id, fn, job, time } = message;
    if (this.lifecycle.jobs.get(id)) return true;
    const copy = _assertClassBrand(_Scheduler_brand, this, _ownedJobs).call(this).find(({ job: held, timing }) => !timing.adopted && held.fn === fn && timing.type === job.type && timing.cron === job.cron && timing.intervalSeconds === job.intervalSeconds && JSON.stringify(timing.payload) === JSON.stringify(job.payload));
    if (copy) {
      if (time < copy.job.time) await this.lifecycle.jobs.reschedule(copy.job.id, time);
      return true;
    }
    await this.lifecycle.jobs.push({
      id,
      fn,
      time,
      payload: {
        ...job,
        adopted: true
      },
      retry: message.retry,
      singleflight: job.type === "interval",
      hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
      recoveryLoop: LEGACY_RECOVERY_LOOP_CALLBACKS.has(fn)
    });
    return true;
  }
  /** Set a delayed, dated, or cron schedule for a registered callback. */
  async set(when, callback, payload, options) {
    await this.lifecycle.ready();
    _assertClassBrand(_Scheduler_brand, this, _validateSchedule).call(this, when, callback, options);
    const result = await _assertClassBrand(_Scheduler_brand, this, _insert).call(this, parseWhen(when, Date.now(), callback), callback, payload, options);
    _assertClassBrand(_Scheduler_brand, this, _emitCreated).call(this, result);
    return result.schedule;
  }
  /** Set a fixed-interval schedule for a registered callback. */
  async every(intervalSeconds, callback, payload, options) {
    await this.lifecycle.ready();
    _assertClassBrand(_Scheduler_brand, this, _validateInterval).call(this, intervalSeconds, callback, options?.retry);
    const result = await _assertClassBrand(_Scheduler_brand, this, _insert).call(this, parseInterval(intervalSeconds, Date.now()), callback, payload, options);
    _assertClassBrand(_Scheduler_brand, this, _emitCreated).call(this, result);
    return result.schedule;
  }
  /** Get a schedule by ID. */
  async get(id) {
    await this.lifecycle.ready();
    return _assertClassBrand(_Scheduler_brand, this, _get).call(this, id);
  }
  /** List schedules matching criteria. */
  async list(criteria = {}) {
    await this.lifecycle.ready();
    return _assertClassBrand(_Scheduler_brand, this, _list).call(this, criteria);
  }
  /**
  * Cancel one schedule owned by this Scheduler.
  *
  * @param id - ID of the schedule to cancel.
  * @returns True when a schedule was cancelled, false when none matched.
  */
  async cancel(id) {
    await this.lifecycle.ready();
    const result = await _assertClassBrand(_Scheduler_brand, this, _cancel).call(this, id);
    if (result.ok && result.callback) _assertClassBrand(_Scheduler_brand, this, _emit).call(this, "schedule:cancel", {
      callback: result.callback,
      id
    });
    return result.ok;
  }
  /**
  * @internal Synchronous read backing Agent's deprecated `getSchedule()`.
  * Not part of the primitive's contract — use {@link get}.
  */
  __DO_NOT_USE_WILL_REMOVE__getSchedule(id) {
    return _assertClassBrand(_Scheduler_brand, this, _get).call(this, id);
  }
  /**
  * @internal Synchronous read backing Agent's deprecated `getSchedules()`.
  * Not part of the primitive's contract — use {@link list}.
  */
  __DO_NOT_USE_WILL_REMOVE__getSchedules(criteria = {}) {
    return _assertClassBrand(_Scheduler_brand, this, _list).call(this, criteria);
  }
};
async function _migrateLegacyScheduleTable(storage) {
  if (!hasTable(storage.sql, "cf_agents_schedules")) return;
  const rows = storage.sql.exec("SELECT * FROM cf_agents_schedules").toArray();
  for (const row of rows) {
    if (row.callback === "_cf_keepAliveHeartbeat") continue;
    let payload;
    try {
      payload = typeof row.payload === "string" ? JSON.parse(row.payload) : void 0;
    } catch (error) {
      console.error(`Skipping schedule "${row.id}" during job-queue migration: its payload is not valid JSON`, error);
      continue;
    }
    let retry;
    try {
      retry = typeof row.retry_options === "string" ? JSON.parse(row.retry_options) : void 0;
    } catch {
      retry = void 0;
    }
    await this.lifecycle.jobs.push({
      id: row.id,
      fn: row.callback,
      time: row.time * 1e3,
      payload: {
        payload,
        retry,
        type: row.type,
        delayInSeconds: row.delayInSeconds ?? void 0,
        cron: row.cron ?? void 0,
        intervalSeconds: row.intervalSeconds ?? void 0,
        owner_path: row.owner_path ?? null,
        owner_path_key: row.owner_path_key ?? null
      },
      retry: resolveRetryConfig(retry, _classPrivateFieldGet2(_retryDefaults, this)),
      singleflight: row.type === "interval",
      hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
      recoveryLoop: LEGACY_RECOVERY_LOOP_CALLBACKS.has(row.callback)
    });
  }
  storage.sql.exec("DROP TABLE cf_agents_schedules");
}
__name(_migrateLegacyScheduleTable, "_migrateLegacyScheduleTable");
function _recurrenceOutcome(timing) {
  if (timing.type === "cron") return { rescheduleAt: nextCronTimeMs(timing.cron ?? "", Date.now()) };
  if (timing.type === "interval") return { rescheduleAt: Date.now() + (timing.intervalSeconds ?? 0) * 1e3 };
}
__name(_recurrenceOutcome, "_recurrenceOutcome");
async function _handOverSoon() {
  const now = Date.now();
  for (const { job, timing } of _assertClassBrand(_Scheduler_brand, this, _ownedJobs).call(this)) {
    if (!timing.owner_path || timing.handover_time !== void 0) continue;
    if (job.time <= now) continue;
    await this.lifecycle.jobs.push({
      id: job.id,
      fn: job.fn,
      time: now,
      payload: {
        ...timing,
        handover_time: job.time
      },
      retry: job.retry,
      singleflight: job.singleflight,
      hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
      recoveryLoop: job.recoveryLoop
    });
  }
}
__name(_handOverSoon, "_handOverSoon");
async function _handOver(job, timing) {
  const { owner_path, owner_path_key, handover_time, ...rest } = timing;
  if (RETIRED_HANDOVER_CALLBACKS.has(job.fn)) return void 0;
  try {
    await this.lifecycle.routes.to({
      key: owner_path_key ?? owner_path,
      data: owner_path
    }, {
      type: "adopt",
      id: job.id,
      fn: job.fn,
      job: rest,
      retry: job.retry,
      time: handover_time ?? job.time
    });
  } catch (error) {
    console.error(`error handing schedule "${job.id}" over`, error);
    if (!this.lifecycle.jobs.get(job.id)) return void 0;
    await this.lifecycle.jobs.push({
      id: job.id,
      fn: job.fn,
      time: Date.now() + HANDOVER_RETRY_MS,
      payload: {
        ...timing,
        handover_time: handover_time ?? job.time
      },
      retry: job.retry,
      singleflight: job.singleflight,
      hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
      recoveryLoop: job.recoveryLoop
    });
    return { rescheduleAt: Date.now() + HANDOVER_RETRY_MS };
  }
}
__name(_handOver, "_handOver");
function _validateSchedule(when, callback, options) {
  if (typeof callback !== "string") throw new Error("Callback must be a string");
  if (!_assertClassBrand(_Scheduler_brand, this, _hasCallback).call(this, callback)) throw new Error(`Unknown scheduled callback "${callback}": not registered on this Scheduler`);
  if (options?.retry) validateRetryOptions(options.retry, _classPrivateFieldGet2(_retryDefaults, this));
  if (!(when instanceof Date) && typeof when !== "number" && typeof when !== "string") throw new Error(`Invalid schedule type: ${JSON.stringify(when)}(${typeof when}) trying to schedule ${callback}`);
  _assertClassBrand(_Scheduler_brand, this, _warnWhenScheduledDuringStartup).call(this, when, callback, options);
}
__name(_validateSchedule, "_validateSchedule");
function _validateInterval(intervalSeconds, callback, retry) {
  validateIntervalSeconds(intervalSeconds);
  if (typeof callback !== "string") throw new Error("Callback must be a string");
  if (!_assertClassBrand(_Scheduler_brand, this, _hasCallback).call(this, callback)) throw new Error(`Unknown scheduled callback "${callback}": not registered on this Scheduler`);
  if (retry) validateRetryOptions(retry, _classPrivateFieldGet2(_retryDefaults, this));
}
__name(_validateInterval, "_validateInterval");
function _warnWhenScheduledDuringStartup(when, callback, options) {
  if (this.lifecycle.status() !== "starting") return;
  if (options?.idempotent !== void 0) return;
  if (typeof when === "string") return;
  if (_classPrivateFieldGet2(_warnedStartupCallbacks, this).has(callback)) return;
  _classPrivateFieldGet2(_warnedStartupCallbacks, this).add(callback);
  console.warn(`Scheduling "${callback}" during startup (e.g. onStart()) without { idempotent: true } creates a new row on every Durable Object restart, which can cause duplicate executions. Pass { idempotent: true } to deduplicate, or use an interval schedule for recurring tasks.`);
}
__name(_warnWhenScheduledDuringStartup, "_warnWhenScheduledDuringStartup");
function _resolveCallback(name) {
  const handler = _classPrivateFieldGet2(_handlers, this)[name];
  if (handler) return handler;
  return schedulerCallbackResolvers.get(this)?.(name);
}
__name(_resolveCallback, "_resolveCallback");
function _hasCallback(name) {
  return _assertClassBrand(_Scheduler_brand, this, _resolveCallback).call(this, name) !== void 0;
}
__name(_hasCallback, "_hasCallback");
function _ownedJobs() {
  const owned = [];
  for (const job of this.lifecycle.jobs.list()) if (isSchedulerJobPayload(job.payload)) owned.push({
    job,
    timing: job.payload
  });
  return owned;
}
__name(_ownedJobs, "_ownedJobs");
async function _insert(timing, callback, payload, options) {
  const idempotent = isRecurring(timing) ? options?.idempotent !== false : Boolean(options?.idempotent);
  const recoveryLoop = options?.recoveryLoop;
  if (idempotent) {
    const existing = _assertClassBrand(_Scheduler_brand, this, _findMatchingJob).call(this, timing, callback, JSON.stringify(payload));
    if (existing) {
      if (recoveryLoop && !existing.job.recoveryLoop) await this.lifecycle.jobs.push({
        id: existing.job.id,
        fn: existing.job.fn,
        time: existing.job.time,
        payload: existing.job.payload,
        retry: existing.job.retry,
        singleflight: existing.job.singleflight,
        exclusive: existing.job.exclusive,
        hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
        recoveryLoop: true
      });
      await this.lifecycle.jobs.rearm();
      return {
        schedule: _assertClassBrand(_Scheduler_brand, this, _jobToSchedule).call(this, existing.job, existing.timing),
        created: false
      };
    }
  }
  const jobPayload = {
    payload,
    retry: options?.retry,
    type: timing.type,
    delayInSeconds: timing.type === "delayed" ? timing.delayInSeconds : void 0,
    cron: timing.type === "cron" ? timing.cron : void 0,
    intervalSeconds: timing.type === "interval" ? timing.intervalSeconds : void 0
  };
  return {
    schedule: {
      id: (await this.lifecycle.jobs.push({
        fn: callback,
        time: timing.time * 1e3,
        payload: jobPayload,
        retry: resolveRetryConfig(options?.retry, _classPrivateFieldGet2(_retryDefaults, this)),
        singleflight: timing.type === "interval",
        hungTimeoutSeconds: _classPrivateFieldGet2(_hungScheduleTimeoutSeconds, this),
        recoveryLoop
      })).id,
      callback,
      payload,
      retry: options?.retry,
      ...timing
    },
    created: true
  };
}
__name(_insert, "_insert");
function _findMatchingJob(timing, callback, payloadJson) {
  for (const owned of _assertClassBrand(_Scheduler_brand, this, _ownedJobs).call(this)) {
    const { job, timing: candidate } = owned;
    if (candidate.type !== timing.type) continue;
    if (job.fn !== callback) continue;
    if (candidate.owner_path) continue;
    if (JSON.stringify(candidate.payload) !== payloadJson) continue;
    if (timing.type === "cron" && candidate.cron !== timing.cron) continue;
    if (timing.type === "interval" && candidate.intervalSeconds !== timing.intervalSeconds) continue;
    return owned;
  }
}
__name(_findMatchingJob, "_findMatchingJob");
function _jobToSchedule(job, timing) {
  return _assertClassBrand(_Scheduler_brand, this, _payloadToSchedule).call(this, job.id, job.fn, timing, Math.floor(job.time / 1e3));
}
__name(_jobToSchedule, "_jobToSchedule");
function _payloadToSchedule(id, fn, timing, timeSeconds) {
  const base = {
    callback: fn,
    id,
    payload: timing.payload,
    retry: timing.retry
  };
  const time = timeSeconds ?? 0;
  switch (timing.type) {
    case "scheduled":
      return {
        ...base,
        time,
        type: "scheduled"
      };
    case "delayed":
      return {
        ...base,
        delayInSeconds: timing.delayInSeconds ?? 0,
        time,
        type: "delayed"
      };
    case "cron":
      return {
        ...base,
        cron: timing.cron ?? "",
        time,
        type: "cron"
      };
    case "interval":
      return {
        ...base,
        intervalSeconds: timing.intervalSeconds ?? 0,
        time,
        type: "interval"
      };
  }
}
__name(_payloadToSchedule, "_payloadToSchedule");
function _get(id) {
  const job = this.lifecycle.jobs.get(id);
  if (!job || !isSchedulerJobPayload(job.payload)) return void 0;
  if (job.payload.owner_path) return void 0;
  return _assertClassBrand(_Scheduler_brand, this, _jobToSchedule).call(this, job, job.payload);
}
__name(_get, "_get");
function _list(criteria = {}) {
  const startSeconds = criteria.timeRange ? Math.floor((criteria.timeRange.start ?? /* @__PURE__ */ new Date(0)).getTime() / 1e3) : null;
  const endSeconds = criteria.timeRange ? Math.floor((criteria.timeRange.end ?? /* @__PURE__ */ new Date(999999999999999)).getTime() / 1e3) : null;
  const schedules = [];
  for (const { job, timing } of _assertClassBrand(_Scheduler_brand, this, _ownedJobs).call(this)) {
    if (timing.owner_path) continue;
    if (criteria.id && job.id !== criteria.id) continue;
    if (criteria.type && timing.type !== criteria.type) continue;
    const timeSeconds = Math.floor(job.time / 1e3);
    if (startSeconds !== null && timeSeconds < startSeconds) continue;
    if (endSeconds !== null && timeSeconds > endSeconds) continue;
    schedules.push(_assertClassBrand(_Scheduler_brand, this, _jobToSchedule).call(this, job, timing));
  }
  return schedules;
}
__name(_list, "_list");
async function _cancel(id) {
  const job = this.lifecycle.jobs.get(id);
  if (!job || !isSchedulerJobPayload(job.payload)) return { ok: false };
  if (job.payload.owner_path) return { ok: false };
  const callback = job.fn;
  await this.lifecycle.jobs.cancel(id);
  return {
    ok: true,
    callback
  };
}
__name(_cancel, "_cancel");
function _emit(type, payload) {
  this.lifecycle.events.emit(type, payload);
}
__name(_emit, "_emit");
function _emitCreated(result) {
  if (!result.created) return;
  _assertClassBrand(_Scheduler_brand, this, _emit).call(this, "schedule:create", {
    callback: result.schedule.callback,
    id: result.schedule.id
  });
}
__name(_emitCreated, "_emitCreated");
declaredScheduleSetOf = /* @__PURE__ */ __name((scheduler) => _classPrivateFieldGet2(_declared, scheduler), "declaredScheduleSetOf");

// src/runtime/wake-security.ts
var replayWindowMs = 5 * 6e4;
var eventLeaseMs = 6 * 6e4;
var rateWindowMs = 6e4;
var maxRequestsPerMinute = 30;
var maxEntries = 256;
function authorizeWakeState(current, nonce, eventId, now) {
  const state = current || { nonces: {}, events: {}, requests: [] };
  state.nonces = pruneRecord(state.nonces, now - replayWindowMs);
  state.events = Object.fromEntries(
    Object.entries(state.events).filter(([, value]) => value.status === "done" || value.expiresAt > now)
  );
  state.requests = state.requests.filter((value) => value > now - rateWindowMs).slice(-maxEntries);
  if (state.nonces[nonce]) return { accepted: false, duplicate: true, duplicateCompleted: false, rateLimited: false, state };
  state.nonces[nonce] = now;
  state.requests.push(now);
  if (state.requests.length > maxRequestsPerMinute) {
    return { accepted: false, duplicate: false, duplicateCompleted: false, rateLimited: true, state: boundState(state) };
  }
  const event = state.events[eventId];
  if (event?.status === "done") {
    return { accepted: false, duplicate: true, duplicateCompleted: true, rateLimited: false, state: boundState(state) };
  }
  if (event?.status === "running" && event.expiresAt > now) {
    return { accepted: false, duplicate: true, duplicateCompleted: false, rateLimited: false, state: boundState(state) };
  }
  state.events[eventId] = { status: "running", expiresAt: now + eventLeaseMs };
  return { accepted: true, duplicate: false, duplicateCompleted: false, rateLimited: false, state: boundState(state) };
}
__name(authorizeWakeState, "authorizeWakeState");
function completeWakeState(state, eventId, now) {
  state.events[eventId] = { status: "done", expiresAt: now + replayWindowMs };
  return boundState(state);
}
__name(completeWakeState, "completeWakeState");
function releaseWakeState(state, eventId) {
  delete state.events[eventId];
  return state;
}
__name(releaseWakeState, "releaseWakeState");
function pruneRecord(input, cutoff) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value > cutoff));
}
__name(pruneRecord, "pruneRecord");
function boundState(state) {
  state.nonces = Object.fromEntries(Object.entries(state.nonces).sort((a, b) => b[1] - a[1]).slice(0, maxEntries));
  state.events = Object.fromEntries(Object.entries(state.events).sort((a, b) => b[1].expiresAt - a[1].expiresAt).slice(0, maxEntries));
  return state;
}
__name(boundState, "boundState");

// src/durable/agent.ts
var APPLIED_VERSION_KEY = "applied_version";
var APPLIED_CONFIG_VERSION_KEY = "applied_config_version";
var LAST_WAKE_KEY = "last_wake_at";
var WAKE_SECURITY_KEY = "wake_security_v1";
var PENDING_REPORTS_KEY = "pending_reports_v1";
function durableObjectName(workspaceID, agentID) {
  return `w:${workspaceID}:a:${agentID}`;
}
__name(durableObjectName, "durableObjectName");
var WorkspaceAgent = class extends DurableObject {
  static {
    __name(this, "WorkspaceAgent");
  }
  /**
   * Callback names are registered unconditionally: a schedule stores the name,
   * not the function, so the map must exist after an eviction wake-up.
   */
  scheduler = new Scheduler({
    callbacks: {
      enqueueDueRun: /* @__PURE__ */ __name((payload, schedule) => this.enqueueDueRun(payload, schedule), "enqueueDueRun")
    },
    retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 4e3 },
    onError: /* @__PURE__ */ __name((error) => {
      console.error("scheduled enqueue failed:", error instanceof Error ? error.message : error);
    }, "onError")
  });
  lifecycle = Lifecycle.install(this).use(this.scheduler);
  /** Durable replay/rate/event gate for authenticated realtime wakes. */
  async authorizeWake(input) {
    const identity = this.identity();
    if (input.workspace_id !== identity.workspaceID || input.agent_id !== identity.agentID) {
      return { accepted: false, duplicate: false, duplicate_completed: false, rate_limited: false };
    }
    return await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get(WAKE_SECURITY_KEY);
      const decision = authorizeWakeState(current, input.nonce, input.event_id, input.now);
      await txn.put(WAKE_SECURITY_KEY, decision.state);
      return {
        accepted: decision.accepted,
        duplicate: decision.duplicate,
        duplicate_completed: decision.duplicateCompleted,
        rate_limited: decision.rateLimited
      };
    });
  }
  async completeWake(eventId) {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get(WAKE_SECURITY_KEY) || { nonces: {}, events: {}, requests: [] };
      await txn.put(WAKE_SECURITY_KEY, completeWakeState(current, eventId, Date.now()));
    });
  }
  async releaseWake(eventId) {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get(WAKE_SECURITY_KEY) || { nonces: {}, events: {}, requests: [] };
      await txn.put(WAKE_SECURITY_KEY, releaseWakeState(current, eventId));
    });
  }
  /**
   * Durable fence for a turn that finished but whose terminal report was never
   * acknowledged. The next wake for this run replays the report instead of
   * re-entering the turn, so a retry cannot re-spend the user's model key.
   */
  async getPendingReport(runId) {
    const state = await this.ctx.storage.get(PENDING_REPORTS_KEY);
    return pendingReportFor(state, runId, Date.now());
  }
  async recordPendingReport(runId, report) {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get(PENDING_REPORTS_KEY);
      await txn.put(PENDING_REPORTS_KEY, recordPendingReportState(current, runId, report, Date.now()));
    });
  }
  async clearPendingReport(runId) {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get(PENDING_REPORTS_KEY);
      await txn.put(PENDING_REPORTS_KEY, clearPendingReportState(current, runId, Date.now()));
    });
  }
  /**
   * Replaces this agent's recurring schedules with the backend's desired state.
   * Idempotent: a no-op sync creates and cancels nothing. Unrelated schedules
   * on the object are never touched (they would be a different callback).
   */
  async syncSchedules(desired, configRevision = 0) {
    await this.lifecycle.start();
    const identity = this.identity();
    const wanted = /* @__PURE__ */ new Map();
    for (const item of desired) {
      if (!item?.schedule_id) continue;
      if (item.enabled) wanted.set(item.schedule_id, item);
    }
    const existing = await this.scheduler.list();
    const existingByScheduleID = /* @__PURE__ */ new Map();
    let cancelled = 0;
    for (const schedule of existing) {
      if (schedule.callback !== "enqueueDueRun") continue;
      const payload = schedule.payload || {};
      const scheduleID = String(payload.schedule_id || "");
      if (!scheduleID) continue;
      const target = wanted.get(scheduleID);
      if (target && sameSignature(schedule, target)) {
        existingByScheduleID.set(scheduleID, schedule);
        continue;
      }
      if (await this.scheduler.cancel(schedule.id)) cancelled++;
    }
    let created = 0;
    let unchanged = 0;
    let skipped = 0;
    for (const [scheduleID, target] of wanted) {
      if (existingByScheduleID.has(scheduleID)) {
        unchanged++;
        continue;
      }
      const payload = {
        workspace_id: identity.workspaceID,
        agent_id: identity.agentID,
        schedule_id: scheduleID,
        schedule_name: target.name,
        ...target.payload || {}
      };
      const options = { idempotent: true };
      try {
        if (target.kind === "once") {
          const runAt = Number(target.run_at_ms || 0);
          if (!Number.isFinite(runAt) || runAt <= 0) continue;
          await this.scheduler.set(new Date(runAt), "enqueueDueRun", payload, options);
        } else if (target.kind === "interval") {
          const seconds = Math.max(1, Math.floor(Number(target.interval_seconds || 0)));
          await this.scheduler.every(seconds, "enqueueDueRun", payload, options);
        } else {
          const cron = String(target.cron || "").trim();
          if (!cron) continue;
          await this.scheduler.set(cron, "enqueueDueRun", payload, options);
        }
      } catch (error) {
        console.error(
          `schedule ${scheduleID} skipped: ${error instanceof Error ? error.message : error}`
        );
        skipped++;
        continue;
      }
      created++;
    }
    const appliedVersion = desired.reduce((max, item) => Math.max(max, Number(item.desired_version || 0)), 0);
    const appliedConfigVersion = Math.max(0, Math.floor(Number(configRevision) || 0));
    await this.ctx.storage.put(APPLIED_VERSION_KEY, appliedVersion);
    await this.ctx.storage.put(APPLIED_CONFIG_VERSION_KEY, appliedConfigVersion);
    if (skipped) {
      console.error(`${skipped} schedule(s) could not be applied`);
    }
    return {
      agent_id: identity.agentID,
      applied_version: appliedVersion,
      applied_config_version: appliedConfigVersion,
      created,
      cancelled,
      unchanged
    };
  }
  /** Small durable state for the backend's `agent_runtime_bindings` row. */
  async getRuntimeState() {
    await this.lifecycle.start();
    const identity = this.identity();
    const appliedVersion = Number(await this.ctx.storage.get(APPLIED_VERSION_KEY) || 0);
    const appliedConfigVersion = Number(await this.ctx.storage.get(APPLIED_CONFIG_VERSION_KEY) || 0);
    const lastWakeAt = await this.ctx.storage.get(LAST_WAKE_KEY) || null;
    const schedules = (await this.scheduler.list()).filter((schedule) => schedule.callback === "enqueueDueRun").map((schedule) => ({
      id: schedule.id,
      schedule_id: String(schedule.payload?.schedule_id || ""),
      type: String(schedule.type || ""),
      next_time: typeof schedule.time === "number" ? schedule.time : null
    }));
    return {
      object_name: this.lifecycle.name || "",
      agent_id: identity.agentID,
      workspace_id: identity.workspaceID,
      applied_version: appliedVersion,
      applied_config_version: appliedConfigVersion,
      last_wake_at: lastWakeAt,
      schedules
    };
  }
  // -------------------------------------------------------------------------
  // Schedule callback: enqueue only. The backend owns run creation + dedupe.
  // -------------------------------------------------------------------------
  async enqueueDueRun(payload, schedule) {
    const agentID = String(payload?.agent_id || this.identity().agentID);
    const scheduleID = String(payload?.schedule_id || "");
    if (!agentID || !scheduleID) return;
    const apiUrl2 = resolveBackendUrl(this.env);
    const token = String(this.env.WORKER_TOKEN || "");
    if (!apiUrl2 || !token) return;
    const occurrence = occurrenceAt(schedule);
    const result = await runtimeFetch(apiUrl2, token, `/agents/${agentID}/scheduled-runs`, {
      method: "POST",
      body: JSON.stringify({ schedule_id: scheduleID, occurrence_at: occurrence })
    });
    await this.ctx.storage.put(LAST_WAKE_KEY, (/* @__PURE__ */ new Date()).toISOString());
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        console.error("scheduled enqueue rejected:", result.status, JSON.stringify(result.body ?? null).slice(0, 200));
      }
      return;
    }
    console.log(`scheduled enqueue accepted: agent=${agentID} schedule=${scheduleID} occurrence=${occurrence}`);
  }
  /**
   * Identity comes from the object name (`w:{workspace}:a:{agent}`), never from
   * user-supplied payload: Cloudflare reads it back as `ctx.id.name`.
   */
  identity() {
    const name = String(this.lifecycle.name || "");
    const match = /^w:([^:]+):a:([^:]+)$/.exec(name);
    if (!match) return { workspaceID: "", agentID: "" };
    return { workspaceID: match[1], agentID: match[2] };
  }
};
function sameSignature(schedule, desired) {
  const payload = schedule.payload || {};
  if (String(payload.schedule_name || "") !== String(desired.name || "")) return false;
  if (desired.kind === "once") {
    if (schedule.type !== "scheduled" && schedule.type !== "delayed") return false;
    const runAt = Number(desired.run_at_ms || 0);
    if (!Number.isFinite(runAt) || runAt <= 0) return false;
    const next = Number(schedule.time || 0);
    if (!next) return false;
    return Math.abs(next * 1e3 - runAt) < 1e3;
  }
  if (desired.kind === "interval") {
    if (schedule.type !== "interval") return false;
    return Number(schedule.intervalSeconds || 0) === Math.max(1, Math.floor(Number(desired.interval_seconds || 0)));
  }
  if (schedule.type !== "cron") return false;
  return String(schedule.cron || "") === String(desired.cron || "").trim();
}
__name(sameSignature, "sameSignature");
function occurrenceAt(schedule) {
  const now = Date.now();
  const stored = Number(schedule?.time || 0) * 1e3;
  if (Number.isFinite(stored) && Math.abs(now - stored) <= 30 * 6e4) {
    return new Date(stored).toISOString();
  }
  const minute = 6e4;
  return new Date(Math.floor(now / minute) * minute).toISOString();
}
__name(occurrenceAt, "occurrenceAt");

// src/index.ts
var WORKER_VERSION = "firmngin-data-agent-worker/2.5.1";
var TURN_TIMEOUT_MS = 4 * 6e4;
var MAX_CONCURRENT_TURNS = 2;
var MAX_BACKGROUND_TURNS = 2;
var TURN_SLOTS = MAX_CONCURRENT_TURNS + MAX_BACKGROUND_TURNS;
var EVENT_PENDING_LIMIT = 256;
var apiUrl = "";
var workerToken = "";
var maxStepsEnv = "";
var maxInteractiveTurnsEnv = "";
var maxBackgroundTurnsEnv = "";
var agentEngine = "pi";
var runtimeEnv = null;
var activeTurnsByLane = {
  [INTERACTIVE_LANE]: 0,
  [BACKGROUND_LANE]: 0
};
function intEnv(raw, fallback, min, max) {
  const parsed = Math.floor(Number(String(raw || "").trim()));
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
__name(intEnv, "intEnv");
function laneTurnCap(lane) {
  return normalizeLane(lane) === BACKGROUND_LANE ? intEnv(maxBackgroundTurnsEnv, MAX_BACKGROUND_TURNS, 1, 16) : intEnv(maxInteractiveTurnsEnv, MAX_CONCURRENT_TURNS, 1, 16);
}
__name(laneTurnCap, "laneTurnCap");
function tryReserveTurn(lane) {
  const key = normalizeLane(lane);
  const active = activeTurnsByLane[key] || 0;
  if (active >= laneTurnCap(key)) return false;
  activeTurnsByLane[key] = active + 1;
  return true;
}
__name(tryReserveTurn, "tryReserveTurn");
function releaseTurn(lane) {
  const key = normalizeLane(lane);
  activeTurnsByLane[key] = Math.max(0, (activeTurnsByLane[key] || 0) - 1);
}
__name(releaseTurn, "releaseTurn");
function runtimeUrl(path) {
  return `${trimSlash(apiUrl)}/api/v1/agent-runtime/worker${path}`;
}
__name(runtimeUrl, "runtimeUrl");
async function agentFetch(path, init, budget, charge = "essential") {
  const response = await fetchWithBudget(budget, runtimeUrl(path), {
    ...init,
    headers: {
      Authorization: `Bearer ${workerToken}`,
      "Content-Type": "application/json",
      ...init.headers || {}
    }
  }, charge);
  if (response.status === 401 || response.status === 403) {
    const body = await response.json().catch(() => ({}));
    const data = body?.data || body || {};
    throw new ApiError(
      response.status,
      data.message || data.error || `Agent runtime rejected the request (${response.status})`,
      data.error || data.error_code || ""
    );
  }
  return response;
}
__name(agentFetch, "agentFetch");
function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error("Request aborted");
}
__name(abortError, "abortError");
var EventStream2 = class {
  constructor(budget, reservation, agentId, runId, conversationId) {
    this.budget = budget;
    this.reservation = reservation;
    this.agentId = agentId;
    this.runId = runId;
    this.conversationId = conversationId;
    this.bestEffortAllowance = budget.bestEffortAllowance(TURN_SLOTS);
  }
  budget;
  reservation;
  agentId;
  runId;
  conversationId;
  static {
    __name(this, "EventStream");
  }
  seq = 0;
  pending = [];
  pendingBytes = 0;
  firstDeltaFlushed = false;
  lastFlushAt = Date.now();
  // Best-effort subrequests this turn may spend. Essential work comes from the
  // invocation budget, terminal work from this run's own reservation.
  bestEffortAllowance;
  bestEffortSpent = 0;
  bufferNoted = false;
  push(type, content = "") {
    this.pending.push({
      run_id: this.runId,
      conversation_id: this.conversationId,
      seq: ++this.seq,
      type,
      content,
      created_at: (/* @__PURE__ */ new Date()).toISOString()
    });
    this.pendingBytes += content.length + 128;
    if (this.pending.length > EVENT_PENDING_LIMIT) this.dropOldestDelta();
  }
  /** Keeps the buffer bounded: the oldest delta (UI text only) goes first. */
  dropOldestDelta() {
    const index = this.pending.findIndex((event) => event.type === "delta");
    const [dropped] = this.pending.splice(index === -1 ? 0 : index, 1);
    if (typeof dropped?.content === "string") this.pendingBytes -= dropped.content.length + 128;
  }
  /**
   * One POST per flush, retried once while the tier still has headroom. A failed
   * batch is re-queued instead of dropped: seq stays monotonic and the next
   * flush (or the terminal message.final/error batch) still delivers it. The
   * terminal batch spends this run's own reserved slot, never another run's.
   */
  async flush(tier = "bestEffort", signal) {
    if (!this.pending.length) return;
    if (!this.canFlush(tier)) {
      if (!this.bufferNoted) {
        this.bufferNoted = true;
        console.log({
          event: "run.stage",
          run_id: this.runId,
          stage: "event_budget_exhausted",
          pending: this.pending.length,
          reason: tier
        });
      }
      return;
    }
    const events = this.pending;
    const bytes = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    let delivered = false;
    let deferred = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && !this.canFlush(tier)) break;
      if (tier === "bestEffort") this.bestEffortSpent++;
      try {
        const response = await agentFetch(
          `/agents/${this.agentId}/runs/${this.runId}/events`,
          { method: "POST", body: JSON.stringify({ events }), signal },
          this.budget,
          tier === "terminal" ? () => this.reservation.takeTerminalEvents() : tier
        );
        if (response.ok) {
          delivered = true;
          break;
        }
      } catch (error) {
        if (signal?.aborted) {
          this.pending = events.concat(this.pending);
          this.pendingBytes += bytes;
          throw abortError(signal);
        }
        if (error instanceof SubrequestBudgetExhaustedError || isSubrequestLimitError(error)) {
          deferred = true;
          break;
        }
      }
    }
    if (delivered) {
      this.lastFlushAt = Date.now();
      return;
    }
    this.pending = events.concat(this.pending);
    this.pendingBytes += bytes;
    this.trimPending();
    this.lastFlushAt = Date.now();
    console.log({
      event: "run.stage",
      run_id: this.runId,
      stage: "event_batch_deferred",
      events: events.length,
      budget_exhausted: deferred || this.budget.exhausted
    });
  }
  /** Re-queued batches can pass the push-time cap, so the buffer is re-trimmed. */
  trimPending() {
    while (this.pending.length > EVENT_PENDING_LIMIT) this.dropOldestDelta();
  }
  canFlush(tier) {
    if (tier === "terminal") return this.reservation.terminalEventsLeft > 0;
    if (tier !== "bestEffort") return this.budget.allows(tier);
    return this.bestEffortSpent < this.bestEffortAllowance && this.budget.allows("bestEffort");
  }
  async pushAndFlush(type, content = "", signal, tier = "bestEffort") {
    this.push(type, content);
    await this.flush(tier, signal);
  }
  async flushIfLarge(signal) {
    if (!this.pending.length) return;
    if (shouldFlushEventBatch({
      events: this.pending.length,
      bytes: this.pendingBytes,
      sinceFlushMs: Date.now() - this.lastFlushAt,
      spent: this.bestEffortSpent,
      allowance: this.bestEffortAllowance,
      firstFlushed: this.firstDeltaFlushed
    })) await this.flush("bestEffort", signal);
  }
  async pushDelta(content, signal) {
    this.push("delta", content);
    if (shouldFlushFirstDelta(this.firstDeltaFlushed)) {
      this.firstDeltaFlushed = true;
      const startedAt = Date.now();
      await this.flush("bestEffort", signal);
      console.log({ event: "run.stage", run_id: this.runId, stage: "first_delta_backend_flush", duration_ms: Date.now() - startedAt });
      return;
    }
    await this.flushIfLarge(signal);
  }
};
var McpClient = class _McpClient {
  constructor(budget, url, token, signal) {
    this.budget = budget;
    this.url = url;
    this.token = token;
    this.signal = signal;
  }
  budget;
  url;
  token;
  signal;
  static {
    __name(this, "McpClient");
  }
  nextId = 1;
  sessionId = "";
  availableTools = [];
  static async connect(budget, url, token, signal) {
    const client = new _McpClient(budget, url, token, signal);
    try {
      const initialized = await client.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "firmngin-data-agent-worker", version: WORKER_VERSION }
      }, signal);
      if (!initialized) return null;
      await client.notify("notifications/initialized", signal);
      const listed = await client.rpc("tools/list", {}, signal);
      client.availableTools = Array.isArray(listed?.tools) ? listed.tools : [];
      return client.availableTools.length ? client : null;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      console.error("MCP connect failed:", error instanceof Error ? error.message : error);
      return null;
    }
  }
  get tools() {
    return this.availableTools;
  }
  async call(name, args) {
    const result = await this.rpc("tools/call", { name, arguments: args });
    if (result?.isError) {
      const text = Array.isArray(result?.content) ? result.content.map((item) => item?.text || "").join("\n") : "";
      throw new Error(text || `Tool ${name} failed`);
    }
    return Array.isArray(result?.content) ? result.content.map((item) => item?.type === "text" ? item.text : JSON.stringify(item)).join("\n") : JSON.stringify(result ?? {});
  }
  async rpc(method, params, signal = this.signal) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    const response = await fetchWithBudget(this.budget, this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal
    }, "essential");
    if (!response.ok) {
      throw new Error(`MCP ${method} failed (${response.status})`);
    }
    this.sessionId = response.headers.get("mcp-session-id") || this.sessionId;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream")) {
      let latest = null;
      for await (const data of sseDataLines(response, signal)) {
        if (!data) continue;
        try {
          const parsed2 = JSON.parse(data);
          if (parsed2?.id === id) return parsed2.result ?? parsed2;
          latest = parsed2;
        } catch {
        }
      }
      return latest?.result ?? null;
    }
    const parsed = await response.json().catch(() => null);
    if (parsed?.error) throw new Error(parsed.error?.message || `MCP ${method} error`);
    return parsed?.result ?? null;
  }
  async notify(method, signal = this.signal) {
    await fetchWithBudget(this.budget, this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method }),
      signal
    }, "essential");
  }
  headers() {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }
};
async function connectMcp(agentId, runId, budget, signal) {
  try {
    const response = await agentFetch(`/agents/${agentId}/mcp-token`, { method: "POST", body: JSON.stringify({ run_id: runId }), signal }, budget);
    if (!response.ok) return null;
    const payload = await response.json();
    const token = payload?.data || payload;
    if (!token?.access_token || !token?.mcp_url) return null;
    return await McpClient.connect(budget, token.mcp_url, token.access_token, signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    console.error("MCP token exchange failed:", error instanceof Error ? error.message : error);
    return null;
  }
}
__name(connectMcp, "connectMcp");
async function claimTurn(budget, agentId, messageId, claimToken, expectedRunId, signal) {
  const response = await agentFetch(`/agents/${agentId}/inbox/${messageId}/claim`, {
    method: "POST",
    headers: { "X-Claim-Token": claimToken },
    body: "{}",
    signal
  }, budget);
  if (response.status === 404) return null;
  if (response.status === 409) throw new ClaimInProgressError();
  if (!response.ok) throw new Error(`claim returned ${response.status}`);
  const payload = await response.json();
  const claim = payload?.data;
  if (!claim?.run_id || claim.run_id !== expectedRunId) {
    throw new Error("claim run binding mismatch");
  }
  return claim;
}
__name(claimTurn, "claimTurn");
var ClaimInProgressError = class extends Error {
  static {
    __name(this, "ClaimInProgressError");
  }
  constructor() {
    super("run is already claimed");
  }
};
var TITLE_TIMEOUT_MS = 15e3;
async function nameConversation(budget, agentId, claim, connection, signal) {
  const content = titleInput(claim.message?.content || "");
  if (!content || !claim.model) return;
  const controller = new AbortController();
  const abortFromParent = /* @__PURE__ */ __name(() => controller.abort(signal?.reason || new Error("Turn finished")), "abortFromParent");
  if (signal?.aborted) abortFromParent();
  else signal?.addEventListener("abort", abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("Naming the thread timed out")), TITLE_TIMEOUT_MS);
  try {
    const result = await callModel(
      budget,
      claim.model,
      [{ role: "user", content: `${TITLE_INSTRUCTION}

${content}` }],
      [],
      async () => {
      },
      connection,
      controller.signal,
      claim.run_id
    );
    const title = cleanConversationTitle(result.content || "");
    if (!title) return;
    const response = await agentFetch(`/agents/${agentId}/runs/${claim.run_id}/title`, {
      method: "POST",
      body: JSON.stringify({ title }),
      signal: controller.signal
    }, budget, "bestEffort");
    if (!response.ok) {
      await response.body?.cancel().catch(() => {
      });
      throw new Error(`Thread title endpoint returned HTTP ${response.status}`);
    }
  } catch (error) {
    console.warn({
      event: "run.stage",
      run_id: claim.run_id,
      stage: "title_unavailable",
      reason: error instanceof Error ? error.message : String(error)
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortFromParent);
  }
}
__name(nameConversation, "nameConversation");
async function runTurn(budget, reservation, agentId, claim, env, parentSignal) {
  const events = new EventStream2(budget, reservation, agentId, claim.run_id, claim.conversation_id);
  const started = Date.now();
  const controller = new AbortController();
  const abortFromParent = /* @__PURE__ */ __name(() => controller.abort(parentSignal?.reason || new Error("Wake request disconnected")), "abortFromParent");
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("Turn exceeded the time budget")), TURN_TIMEOUT_MS);
  try {
    await events.pushAndFlush("message.start", "", controller.signal);
    const connection = modelConnection(env, claim);
    const naming = shouldNameConversation(claim) ? nameConversation(budget, agentId, claim, connection, controller.signal) : null;
    const turn = agentEngine === "builtin" ? await executeTurnBuiltin(budget, agentId, claim, events, connection, controller.signal) : await executeTurnPi(agentId, claim, events, piEngineDeps(budget, claim.run_id, connection), controller.signal);
    await events.pushAndFlush("message.final", turn.content, controller.signal, "terminal");
    const report = {
      status: "succeeded",
      content: turn.content,
      output: turn.content,
      tool_loop_hit: turn.toolLoopHit
    };
    const outcome = await finishRun(budget, reservation, agentId, claim.run_id, report, controller.signal);
    if (naming) await naming;
    if (outcome === "delivered") {
      console.log(`run ${claim.run_id} succeeded in ${Date.now() - started}ms`);
    } else {
      console.warn({
        event: "run.stage",
        run_id: claim.run_id,
        stage: "terminal_report_unconfirmed",
        outcome,
        subrequests_remaining: budget.remaining()
      });
    }
    return { outcome, report };
  } catch (error) {
    if (parentSignal?.aborted) throw error;
    const message = error instanceof Error ? error.message : "Unexpected worker failure";
    const code = error instanceof ApiError && error.errorCode ? error.errorCode : "WORKER_ERROR";
    console.error(`run ${claim.run_id} failed:`, message);
    await events.pushAndFlush("error", message, void 0, "terminal").catch(() => {
    });
    const report = { status: "failed", error_code: code, error_message: message, tool_loop_hit: false };
    const outcome = await finishRun(budget, reservation, agentId, claim.run_id, report);
    if (outcome !== "delivered") {
      console.warn({
        event: "run.stage",
        run_id: claim.run_id,
        stage: "terminal_report_unconfirmed",
        outcome,
        status: "failed",
        subrequests_remaining: budget.remaining()
      });
    }
    return { outcome, report };
  } finally {
    clearTimeout(timeout);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}
__name(runTurn, "runTurn");
function piEngineDeps(budget, runId, connection) {
  return {
    connection,
    connectMcp: /* @__PURE__ */ __name((agentId, signal) => connectMcp(agentId, runId, budget, signal), "connectMcp"),
    maxSteps: Math.max(1, Number(maxStepsEnv || 8)),
    budget
  };
}
__name(piEngineDeps, "piEngineDeps");
async function executeTurnBuiltin(budget, agentId, claim, events, connection, signal) {
  const model = claim.model;
  if (!model) throw new ApiError(0, "Agent config has no model", "CONFIG_INVALID");
  const mcpStartedAt = Date.now();
  const mcpEnabled = shouldConnectMcp(claim);
  const mcp = mcpEnabled ? await connectMcp(agentId, claim.run_id, budget, signal) : null;
  console.log({
    event: "run.stage",
    run_id: claim.run_id,
    stage: "mcp_preflight",
    duration_ms: Date.now() - mcpStartedAt,
    enabled: mcpEnabled
  });
  const tools = mcp?.tools || [];
  const systemContent = composeSystemPrompt({
    agentName: claim.agent_name,
    platformText: claim.platform_prompt,
    taskText: claim.task_prompt
  });
  const messages2 = [
    { role: "system", content: systemContent },
    ...(claim.history || []).filter((item) => item.role === "user" || item.role === "assistant").map((item) => ({ role: item.role, content: item.content || "" })),
    { role: "user", content: claim.message?.content || "" }
  ];
  const maxSteps = Math.max(1, Number(maxStepsEnv || 8));
  let finalContent = "";
  let toolLoopHit = false;
  for (let step = 0; step < maxSteps; step++) {
    const result = await callModel(budget, model, messages2, tools, async (text) => {
      await events.pushDelta(text, signal);
    }, connection, signal, claim.run_id);
    if (result.content) finalContent = result.content;
    if (!result.toolCalls.length) break;
    messages2.push({
      role: "assistant",
      content: result.content,
      tool_calls: result.toolCalls.map((call) => ({
        id: call.id || `call_${step}_${call.name}`,
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" }
      }))
    });
    for (const call of result.toolCalls) {
      let toolOutput = "";
      try {
        if (!mcp) throw new Error("Tool execution is unavailable");
        await events.pushAndFlush("tool.call", JSON.stringify({ name: call.name, arguments: safeJson(call.arguments) }), signal);
        toolOutput = await mcp.call(call.name, safeJson(call.arguments));
        await events.pushAndFlush("tool.result", JSON.stringify({ name: call.name, summary: summarize(toolOutput) }), signal);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        const message = error instanceof Error ? error.message : "Tool failed";
        await events.pushAndFlush("tool.result", JSON.stringify({ name: call.name, error: message }), signal);
        toolOutput = `Tool error: ${message}`;
      }
      messages2.push({ role: "tool", tool_call_id: call.id || `call_${step}_${call.name}`, content: toolOutput });
    }
    finalContent = "";
    toolLoopHit = step + 1 >= maxSteps;
  }
  await events.flush("bestEffort", signal);
  return { content: finalContent, toolLoopHit };
}
__name(executeTurnBuiltin, "executeTurnBuiltin");
async function finishRun(budget, reservation, agentId, runId, report, signal) {
  for (let attempt = 0; attempt < REPORT_ATTEMPTS_PER_RUN; attempt++) {
    try {
      const response = await agentFetch(`/agents/${agentId}/runs/${runId}`, {
        method: "PATCH",
        body: JSON.stringify(report),
        signal
      }, budget, () => reservation.takeReport());
      const outcome = classifyRunReport(response.status);
      if (outcome === "delivered") return "delivered";
      if (outcome === "rejected") return "rejected";
    } catch (error) {
      if (error instanceof SubrequestBudgetExhaustedError || isSubrequestLimitError(error)) return "unsent";
      if (error instanceof ApiError) throw error;
      if (signal?.aborted) throw abortError(signal);
    }
  }
  return "ambiguous";
}
__name(finishRun, "finishRun");
async function replayPendingReport(budget, reservation, wake, pending, signal) {
  try {
    return await finishRun(budget, reservation, wake.agent_id, wake.run_id, toTerminalReport(pending), signal);
  } catch (error) {
    console.error("pending report replay failed:", error instanceof Error ? error.message : error);
    return "unsent";
  }
}
__name(replayPendingReport, "replayPendingReport");
async function handleWake(request, budget, env) {
  const secret = await wakeSigningKey();
  const namespace = runtimeEnv?.WORKSPACE_AGENT;
  if (!secret || !namespace) {
    return Response.json({ ok: false, error: "WAKE_NOT_CONFIGURED" }, { status: 503 });
  }
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 8192) return Response.json({ ok: false, error: "BODY_TOO_LARGE" }, { status: 413 });
  let raw;
  try {
    raw = await readBoundedRequestBody(request, 8192);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ ok: false, error: "BODY_TOO_LARGE" }, { status: 413 });
    }
    return Response.json({ ok: false, error: "INVALID_WAKE_BODY" }, { status: 400 });
  }
  let binding;
  try {
    binding = await verifyWakeSignature(request, raw, secret);
  } catch (error) {
    const status = error instanceof WakeAuthError ? error.status : 401;
    return Response.json({ ok: false, error: "INVALID_WAKE_SIGNATURE" }, { status });
  }
  let wake;
  try {
    wake = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ ok: false, error: "INVALID_WAKE_BODY" }, { status: 400 });
  }
  if (!wake?.event_id || !wake?.run_id || !wake?.agent_id || !Number.isSafeInteger(wake?.message_id) || wake.deployment_id !== binding.deploymentId || wake.workspace_id !== binding.workspaceId) {
    return Response.json({ ok: false, error: "WAKE_BINDING_MISMATCH" }, { status: 403 });
  }
  const wakeLane = normalizeLane(wake.lane);
  if (!tryReserveTurn(wakeLane)) {
    return Response.json({ ok: false, error: "TURN_CAPACITY_EXHAUSTED" }, { status: 429, headers: { "Retry-After": "2" } });
  }
  let turnSlotTransferred = false;
  let reservation = null;
  try {
    reservation = budget.reserveRun(wake.run_id);
    if (!reservation) {
      return Response.json({ ok: false, error: "SUBREQUEST_BUDGET_EXHAUSTED" }, { status: 503, headers: { "Retry-After": "2" } });
    }
    if (!budget.take("essential")) {
      return Response.json({ ok: false, error: "SUBREQUEST_BUDGET_EXHAUSTED" }, { status: 503, headers: { "Retry-After": "2" } });
    }
    const object = namespace.getByName(durableObjectName(wake.workspace_id, wake.agent_id));
    const authorization = await object.authorizeWake({
      workspace_id: wake.workspace_id,
      agent_id: wake.agent_id,
      event_id: wake.event_id,
      nonce: binding.nonce,
      now: Date.now()
    });
    if (authorization.rate_limited) {
      return Response.json({ ok: false, error: "WAKE_RATE_LIMITED" }, { status: 429, headers: { "Retry-After": "60" } });
    }
    if (!authorization.accepted) {
      if (authorization.duplicate_completed) {
        return Response.json({ ok: true, duplicate: true, run_id: wake.run_id });
      }
      if (authorization.duplicate) {
        return Response.json({ ok: false, error: "WAKE_IN_PROGRESS" }, { status: 409, headers: { "Retry-After": "2" } });
      }
      return Response.json({ ok: false, error: "WAKE_WORKSPACE_MISMATCH" }, { status: 403 });
    }
    const pending = await object.getPendingReport(wake.run_id);
    if (pending) {
      const outcome = await replayPendingReport(budget, reservation, wake, pending, request.signal);
      if (outcome === "delivered") {
        await object.clearPendingReport(wake.run_id);
        await object.completeWake(wake.event_id);
        return Response.json({ ok: true, duplicate: true, run_id: wake.run_id });
      }
      await object.releaseWake(wake.event_id).catch(() => void 0);
      return Response.json(
        { ok: false, error: "WAKE_REPORT_UNCONFIRMED", run_id: wake.run_id },
        { status: 503, headers: { "Retry-After": "2" } }
      );
    }
    let claim;
    try {
      claim = await claimTurn(budget, wake.agent_id, wake.message_id, wake.event_id, wake.run_id, request.signal);
    } catch (error) {
      await object.releaseWake(wake.event_id);
      console.error("wake claim failed:", error instanceof Error ? error.message : error);
      if (error instanceof ClaimInProgressError) {
        return Response.json({ ok: false, error: "WAKE_IN_PROGRESS", run_id: wake.run_id }, { status: 409, headers: { "Retry-After": "2" } });
      }
      return Response.json({ ok: false, error: "WAKE_CLAIM_FAILED" }, { status: 502 });
    }
    if (!claim) {
      await object.releaseWake(wake.event_id);
      return Response.json({ ok: false, error: "WAKE_CLAIM_NOT_FOUND", run_id: wake.run_id }, { status: 409, headers: { "Retry-After": "2" } });
    }
    const turnController = new AbortController();
    const abortTurn = /* @__PURE__ */ __name(() => {
      if (!turnController.signal.aborted) {
        turnController.abort(request.signal.reason || new Error("Wake request disconnected"));
      }
    }, "abortTurn");
    if (request.signal.aborted) abortTurn();
    else request.signal.addEventListener("abort", abortTurn, { once: true });
    let streamClosed = false;
    let heartbeat;
    const stream = new ReadableStream({
      start(controller) {
        const encode = /* @__PURE__ */ __name((value) => new TextEncoder().encode(`${JSON.stringify(value)}
`), "encode");
        const enqueue = /* @__PURE__ */ __name((value) => {
          if (streamClosed) return false;
          try {
            controller.enqueue(encode(value));
            return true;
          } catch {
            streamClosed = true;
            abortTurn();
            return false;
          }
        }, "enqueue");
        enqueue({ type: "accepted", event_id: wake.event_id });
        heartbeat = setInterval(() => enqueue({ type: "heartbeat" }), 15e3);
        void (async () => {
          try {
            const turn = await runTurn(budget, reservation, wake.agent_id, claim, env, turnController.signal);
            if (shouldCompleteWake(turn.outcome)) {
              await object.completeWake(wake.event_id);
              enqueue({ type: "complete", run_id: wake.run_id });
              return;
            }
            await object.recordPendingReport(wake.run_id, turn.report);
            await object.releaseWake(wake.event_id);
            enqueue({ type: "error" });
          } catch {
            await object.releaseWake(wake.event_id).catch(() => {
            });
            enqueue({ type: "error" });
          } finally {
            reservation?.release();
            releaseTurn(wakeLane);
            if (heartbeat) clearInterval(heartbeat);
            request.signal.removeEventListener("abort", abortTurn);
            if (!streamClosed) {
              streamClosed = true;
              controller.close();
            }
          }
        })();
      },
      cancel(reason) {
        streamClosed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (!turnController.signal.aborted) {
          turnController.abort(reason instanceof Error ? reason : new Error("Wake response cancelled"));
        }
      }
    });
    turnSlotTransferred = true;
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" }
    });
  } finally {
    if (!turnSlotTransferred) {
      reservation?.release();
      releaseTurn(wakeLane);
    }
  }
}
__name(handleWake, "handleWake");
async function fetchDesiredSchedules(agentId, budget) {
  try {
    const response = await agentFetch(`/agents/${agentId}/schedules`, { method: "GET" }, budget);
    if (!response.ok) {
      if (response.status !== 404) {
        console.error("schedule sync fetch failed:", response.status);
      }
      return null;
    }
    const payload = await response.json();
    return Array.isArray(payload?.data) ? payload.data : [];
  } catch (error) {
    console.error("schedule sync fetch failed:", error instanceof Error ? error.message : error);
    return null;
  }
}
__name(fetchDesiredSchedules, "fetchDesiredSchedules");
async function syncAgentDurableObjects(agents, budget) {
  const owned = /* @__PURE__ */ new Set();
  const namespace = runtimeEnv?.WORKSPACE_AGENT;
  if (!namespace) {
    console.error("WORKSPACE_AGENT binding is missing: user schedules cannot run (no fallback scheduler exists)");
    return owned;
  }
  for (const agent of agents) {
    const workspaceId = String(agent.workspace_id || "").trim();
    if (!workspaceId) {
      continue;
    }
    try {
      const desired = await fetchDesiredSchedules(agent.id, budget);
      if (!scheduleSyncOwnsAgent(desired)) continue;
      const stub = namespace.getByName(durableObjectName(workspaceId, agent.id));
      const result = await stub.syncSchedules(desired, Number(agent.config_revision || 0));
      owned.add(agent.id);
      try {
        await agentFetch(`/agents/${agent.id}/runtime-binding`, {
          method: "POST",
          body: JSON.stringify({
            do_name: durableObjectName(workspaceId, agent.id),
            applied_config_version: result.applied_config_version
          })
        }, budget);
      } catch (error) {
        console.error(`runtime binding report failed for agent ${agent.id}:`, error instanceof Error ? error.message : error);
      }
      if (result.created || result.cancelled) {
        console.log(
          `durable object synced: agent=${agent.id} created=${result.created} cancelled=${result.cancelled} applied=${result.applied_version}`
        );
      }
    } catch (error) {
      console.error(`durable object sync failed for agent ${agent.id}:`, error instanceof Error ? error.message : error);
    }
  }
  return owned;
}
__name(syncAgentDurableObjects, "syncAgentDurableObjects");
function applyEnv(env) {
  runtimeEnv = env;
  apiUrl = resolveBackendUrl(env);
  workerToken = env.WORKER_TOKEN || "";
  maxStepsEnv = env.MAX_STEPS || "";
  maxInteractiveTurnsEnv = env.MAX_INTERACTIVE_TURNS || "";
  maxBackgroundTurnsEnv = env.MAX_BACKGROUND_TURNS || "";
  agentEngine = String(env.AGENT_ENGINE || "").trim().toLowerCase() === "builtin" ? "builtin" : "pi";
}
__name(applyEnv, "applyEnv");
function isBaseConfigured() {
  return Boolean(workerToken) && Boolean(apiUrl) && !isPlaceholderToken(workerToken) && Boolean(resolveModelApiKey(runtimeEnv || {}));
}
__name(isBaseConfigured, "isBaseConfigured");
var SCHEDULES_MAX_AGENTS = 20;
var SCHEDULES_BODY_LIMIT_BYTES = 8192;
function wakeCallback() {
  return resolveWakeCallbackUrl({
    baseUrl: runtimeEnv?.WORKER_BASE_URL,
    callbackUrl: runtimeEnv?.WAKE_CALLBACK_URL
  });
}
__name(wakeCallback, "wakeCallback");
async function wakeSigningKey() {
  const explicit = String(runtimeEnv?.WAKE_SECRET || "").trim();
  if (explicit && !isPlaceholderToken(explicit)) return explicit;
  const token = String(runtimeEnv?.WORKER_TOKEN || "").trim();
  return isPlaceholderToken(token) ? "" : deriveWakeSigningKey(token);
}
__name(wakeSigningKey, "wakeSigningKey");
async function isWakeConfigured() {
  const wakeSecretBytes = new TextEncoder().encode(await wakeSigningKey()).byteLength;
  return wakeSecretBytes >= 32 && wakeSecretBytes <= 256 && Boolean(wakeCallback().url) && Boolean(runtimeEnv?.WORKSPACE_AGENT);
}
__name(isWakeConfigured, "isWakeConfigured");
var HANDSHAKE_MIN_INTERVAL_MS = 6e4;
var lastHandshakeAt = 0;
async function handshake(trace, budget, env) {
  const provider = deployedProvider(env);
  const wake = wakeCallback();
  const wakeConfigured = await isWakeConfigured();
  await traceRegistration(trace, apiUrl, workerToken, "handshake", {
    runtime_version: WORKER_VERSION,
    nonce: crypto.randomUUID(),
    ...provider ? { model_provider: provider } : {},
    ...wakeConfigured && wake.url ? { wake_url: wake.url, wake_secret: await wakeSigningKey() } : {}
  }, budget);
}
__name(handshake, "handshake");
async function handleSchedules(request, budget) {
  const secret = await wakeSigningKey();
  if (!secret || !runtimeEnv?.WORKSPACE_AGENT) {
    return Response.json({ ok: false, error: "SCHEDULES_NOT_CONFIGURED" }, { status: 503 });
  }
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > SCHEDULES_BODY_LIMIT_BYTES) {
    return Response.json({ ok: false, error: "BODY_TOO_LARGE" }, { status: 413 });
  }
  let raw;
  try {
    raw = await readBoundedRequestBody(request, SCHEDULES_BODY_LIMIT_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ ok: false, error: "BODY_TOO_LARGE" }, { status: 413 });
    }
    return Response.json({ ok: false, error: "INVALID_SCHEDULES_BODY" }, { status: 400 });
  }
  let binding;
  try {
    binding = await verifyWakeSignature(request, raw, secret);
  } catch (error) {
    const status = error instanceof WakeAuthError ? error.status : 401;
    return Response.json({ ok: false, error: "INVALID_WAKE_SIGNATURE" }, { status });
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ ok: false, error: "INVALID_SCHEDULES_BODY" }, { status: 400 });
  }
  const agents = Array.isArray(parsed?.agents) ? parsed.agents : null;
  if (!agents || agents.length > SCHEDULES_MAX_AGENTS) {
    return Response.json({ ok: false, error: "INVALID_SCHEDULES_BODY" }, { status: 400 });
  }
  const signedWorkspace = binding.workspaceId.toLowerCase();
  for (const agent of agents) {
    if (!isUuid(String(agent?.id || "")) || !isUuid(String(agent?.workspace_id || "")) || String(agent.workspace_id).toLowerCase() !== signedWorkspace) {
      return Response.json({ ok: false, error: "INVALID_SCHEDULES_BODY" }, { status: 400 });
    }
  }
  const owned = await syncAgentDurableObjects(agents, budget);
  return Response.json({ ok: true, agents: [...owned] });
}
__name(handleSchedules, "handleSchedules");
var index_default = {
  // GET / serves the illustration or health JSON. The paid-work ingress is the authenticated
  // POST /v1/wake route; schedule sync arrives as a signed POST /v1/schedules.
  async fetch(request, env, ctx) {
    applyEnv(env);
    const trace = runtimeTrace(env, WORKER_VERSION, "fetch");
    logRuntimeTrace(trace, "runtime.invocation.start", { method: request.method });
    const requestURL = new URL(request.url);
    const route = classifyRuntimeRoute(request.method, requestURL.pathname, requestURL.search);
    if (route === "method_not_allowed") {
      return Response.json({ ok: false, error: "METHOD_NOT_ALLOWED" }, { status: 405, headers: { Allow: "POST" } });
    }
    if (route === "not_found") {
      return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    const baseConfigured = isBaseConfigured();
    const wakeConfigured = await isWakeConfigured();
    const wake = wakeCallback();
    if (route === "chat_storage") {
      if (!wakeConfigured || !env.CHAT_DB || !env.CHAT_FILES) {
        return Response.json({ ok: false, error: "CHAT_STORAGE_UNAVAILABLE" }, { status: 503 });
      }
      return handleChatStorage(request, await wakeSigningKey(), env.CHAT_DB, env.CHAT_FILES);
    }
    if (route === "wake") {
      if (!baseConfigured || !wakeConfigured) {
        logRuntimeTrace(trace, "runtime.configuration.invalid", {}, true);
        return Response.json({ ok: false, error: "WAKE_NOT_CONFIGURED" }, { status: 503 });
      }
      return await handleWake(request, createSubrequestBudget(env.SUBREQUEST_BUDGET), env);
    }
    if (route === "schedules") {
      if (!baseConfigured || !wakeConfigured) {
        logRuntimeTrace(trace, "runtime.configuration.invalid", {}, true);
        return Response.json({ ok: false, error: "SCHEDULES_NOT_CONFIGURED" }, { status: 503 });
      }
      return await handleSchedules(request, createSubrequestBudget(env.SUBREQUEST_BUDGET));
    }
    if (baseConfigured && Date.now() - lastHandshakeAt > HANDSHAKE_MIN_INTERVAL_MS) {
      lastHandshakeAt = Date.now();
      ctx.waitUntil(
        handshake(trace, createSubrequestBudget(env.SUBREQUEST_BUDGET), env).catch((error) => {
          console.error("worker handshake failed:", error instanceof Error ? error.message : error);
        })
      );
    }
    const accept = request.headers.get("Accept") ?? "";
    if (accept.split(",").some((type) => type.trim().toLowerCase() === "text/html")) {
      return new Response(landingHTML, {
        headers: { "Content-Type": "text/html; charset=utf-8", Vary: "Accept" }
      });
    }
    return Response.json({
      ok: true,
      version: WORKER_VERSION,
      environment: String(env.ENVIRONMENT || "").toLowerCase() === "development" ? "development" : "production",
      backend: apiUrl,
      token_configured: !isPlaceholderToken(workerToken),
      configured: baseConfigured,
      model_provider: deployedProvider(env) || void 0,
      wake_configured: wakeConfigured,
      chat_storage_ready: Boolean(env.CHAT_DB && env.CHAT_FILES),
      wake_url_source: wake.source
    }, { headers: { Vary: "Accept" } });
  }
};
export {
  EventStream2 as EventStream,
  McpClient,
  WorkspaceAgent,
  cleanConversationTitle,
  index_default as default,
  normalizeLane,
  planLaneBatches,
  shouldConnectMcp,
  shouldFlushFirstDelta,
  shouldNameConversation,
  turnBatchCapacity
};
//# sourceMappingURL=index.js.map
