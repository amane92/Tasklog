import type { Node, Rule } from '../rule.ts';

// Variables that hold what the client sent: the parsed body, form data, and the request or context itself.
const REQUEST_INPUT = new Set(['body', 'input', 'params', 'payload', 'fd', 'request', 'req', 'c']);

// Array methods that join fragments the code built itself.
const FRAGMENT_METHODS = new Set(['join', 'map']);

const rule: Rule = {
  meta: {
    type: 'problem',
    docs: { description: 'SQL text passed to `prepare()` holds no request input; values go through `?` and `bind()`.' },
    messages: {
      input:
        'This puts a value into the SQL text. Write `?` and pass the value to `bind()`. For a column name or a sort order, pick it from a fixed list first.',
    },
  },
  create(context) {
    /** The first part of `node` that can carry request input into the SQL text, or null when every part is a fragment the code wrote. */
    function inputIn(node: Node): Node | null {
      switch (node.type) {
        case 'Literal':
          return null;
        case 'Identifier':
          return REQUEST_INPUT.has(node.name) ? node : null;
        case 'MemberExpression': {
          if (node.computed && node.property.type !== 'Literal') return node;
          return inputIn(node.object);
        }
        case 'TemplateLiteral':
          return node.expressions.map(inputIn).find(Boolean) ?? null;
        case 'ConditionalExpression':
          return inputIn(node.consequent) ?? inputIn(node.alternate);
        case 'LogicalExpression':
        case 'BinaryExpression':
          return (node.left.type === 'PrivateIdentifier' ? null : inputIn(node.left)) ?? inputIn(node.right);
        case 'CallExpression': {
          const { callee } = node;
          if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return node;
          if (!FRAGMENT_METHODS.has(callee.property.name)) return node;
          for (const arg of node.arguments) {
            // A `map` callback adds its returned expression to the SQL text.
            const emitted = arg.type === 'ArrowFunctionExpression' ? (arg.body.type === 'BlockStatement' ? null : arg.body) : arg;
            const found = emitted && inputIn(emitted);
            if (found) return found;
          }
          return inputIn(callee.object);
        }
        default:
          return node;
      }
    }

    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier' || callee.property.name !== 'prepare') return;
        const sql = node.arguments[0] as Node | undefined;
        if (sql?.type !== 'TemplateLiteral') return;
        for (const expression of sql.expressions) {
          const found = inputIn(expression);
          if (found) context.report({ node: found, messageId: 'input' });
        }
      },
    };
  },
};

export default rule;
