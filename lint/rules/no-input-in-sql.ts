import type { Node, Rule } from '../rule.ts';

// Variables that hold what the client sent: the parsed body, form data, and the request or context itself.
const REQUEST_INPUT = new Set(['body', 'input', 'params', 'payload', 'fd', 'request', 'req', 'c']);

// Array methods that join fragments the code built itself.
const FRAGMENT_METHODS = new Set(['join', 'map']);

const rule: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'SQL text built for `prepare()` holds no request input; values go through `?` and `bind()`. Only what is written in the call is checked, not values read into a variable first.',
    },
    messages: {
      input:
        'This puts a value into the SQL text. Write `?` and pass the value to `bind()`. For a column name or a sort order, pick it from a fixed list first.',
    },
  },
  create(context) {
    /** The first part of `node` that can carry request input into the SQL text, or null when every part is a fragment the code wrote. */
    function inputIn(node: Node | null): Node | null {
      if (!node) return null;
      switch (node.type) {
        case 'Literal':
          return null;
        case 'Identifier':
          return REQUEST_INPUT.has(node.name) ? node : null;
        case 'MemberExpression':
          return node.computed && node.property.type !== 'Literal' ? node : inputIn(node.object);
        case 'TemplateLiteral':
          return node.expressions.map(inputIn).find(Boolean) ?? null;
        case 'ArrayExpression':
          return node.elements.map(inputIn).find(Boolean) ?? null;
        case 'ConditionalExpression':
          return inputIn(node.consequent) ?? inputIn(node.alternate);
        case 'LogicalExpression':
        case 'BinaryExpression':
          return (node.left.type === 'PrivateIdentifier' ? null : inputIn(node.left)) ?? inputIn(node.right);
        case 'ArrowFunctionExpression':
          // A `map` callback adds what it returns to the SQL text. A block body is not followed, so it is reported.
          return inputIn(node.body);
        case 'CallExpression': {
          const { callee } = node;
          if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier' || !FRAGMENT_METHODS.has(callee.property.name)) {
            return node;
          }
          return node.arguments.map(inputIn).find(Boolean) ?? inputIn(callee.object);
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
        if (sql?.type !== 'TemplateLiteral' && sql?.type !== 'BinaryExpression') return;
        const found = inputIn(sql);
        if (found) context.report({ node: found, messageId: 'input' });
      },
    };
  },
};

export default rule;
