import { all, create, type MathNode } from "mathjs";
import { z } from "zod";
import { defineTool, type Tool } from "./tool.ts";

const math = create(all);

// Evaluation is synchronous and can't be interrupted, so only constructs whose cost is bounded
// by the input length are allowed.
const operators = new Set([
    "add",
    "subtract",
    "multiply",
    "divide",
    "unaryMinus",
    "unaryPlus",
    "pow",
    "mod",
    "factorial",
    "to",
    "equal",
    "unequal",
    "smaller",
    "larger",
    "smallerEq",
    "largerEq",
    "and",
    "or",
    "xor",
    "not",
]);

const functions = new Set([
    "abs",
    "factorial",
    "ceil",
    "floor",
    "round",
    "fix",
    "sign",
    "sqrt",
    "cbrt",
    "nthRoot",
    "exp",
    "expm1",
    "log",
    "log10",
    "log2",
    "log1p",
    "pow",
    "mod",
    "gcd",
    "lcm",
    "hypot",
    "min",
    "max",
    "mean",
    "median",
    "sum",
    "sin",
    "cos",
    "tan",
    "asin",
    "acos",
    "atan",
    "atan2",
    "sinh",
    "cosh",
    "tanh",
    "sec",
    "csc",
    "cot",
    "unit",
    "to",
    "number",
]);

const allowedTypes = new Set([
    "ConstantNode",
    "SymbolNode",
    "OperatorNode",
    "ParenthesisNode",
    "ConditionalNode",
    "RelationalNode",
    "FunctionNode",
]);

const unsupported: Record<string, string> = {
    AssignmentNode: "Assignments are not supported",
    FunctionAssignmentNode: "Function definitions are not supported",
    BlockNode: "Multiple statements are not supported",
    ArrayNode: "Lists and matrices are not supported",
    ObjectNode: "Objects are not supported",
    IndexNode: "Indexing is not supported",
    AccessorNode: "Property access is not supported",
    RangeNode: "Ranges are not supported",
};

const reject = (message: string): never => {
    throw new Error(message);
};

/** Throws for any node outside the allowlist, naming it in words that can be read aloud. */
const checkNode = (node: MathNode, parent: MathNode | null): void => {
    if (!allowedTypes.has(node.type)) {
        reject(unsupported[node.type] ?? `\`${node.type}\` is not supported`);
    }

    if (math.isOperatorNode(node)) {
        if (!operators.has(node.fn)) reject(`\`${node.op}\` is not supported`);
    } else if (math.isFunctionNode(node)) {
        const callee: unknown = node.fn;

        if (!math.isSymbolNode(callee)) reject("Calling a computed function is not supported");
        else if (!functions.has(callee.name)) reject(`\`${callee.name}\` is not supported`);
    } else if (math.isSymbolNode(node)) {
        const isCallee = math.isFunctionNode(parent) && parent.fn === node;
        const isFunctionValue = typeof Reflect.get(math, node.name) === "function";

        if (!isCallee && isFunctionValue) reject(`\`${node.name}\` is not supported on its own`);
    }
};

const evaluate = (expression: string): string => {
    const node = math.parse(expression);

    node.traverse((child, _path, parent) => checkNode(child, parent));

    return math.format(node.evaluate({}), { precision: 14 });
};

/** Evaluates arithmetic and unit conversions with mathjs. */
export const calculatorTool = (): Tool =>
    defineTool({
        name: "calculator",
        description:
            "Evaluates an arithmetic expression or unit conversion in mathjs syntax. Supports arithmetic, powers and roots (`2^10`, `sqrt(2)`), logs, trigonometry, rounding, min and max, and unit conversion with `to`, e.g. `5 km to mi`, `20 degC to degF`, `3 ft + 2 in to cm`. Lists, variables and function definitions are not supported.",
        effect_class: "read",
        timeout_ms: 1000,
        input: z.strictObject({
            expression: z.string().min(1).max(500).describe("The expression to evaluate."),
        }),
        run: (input) => Promise.resolve(evaluate(input.expression)),
    });
