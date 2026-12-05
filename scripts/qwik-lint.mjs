function declaration(context, identifier) {
  if (identifier?.type !== 'Identifier') return
  for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name)
    if (variable) return variable.defs[0]?.node
  }
}

const synchronousComputed = {
  meta: {
    type: 'problem',
    messages: { async: 'Use a Qwik task or resource for asynchronous work. A computed signal must be synchronous.' },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.source.value !== '@builder.io/qwik') return
        for (const specifier of node.specifiers) {
          const namespace = specifier.type === 'ImportNamespaceSpecifier'
          if (!namespace && specifier.imported?.name !== 'useComputed$') continue
          const [binding] = context.sourceCode.getDeclaredVariables(specifier)
          for (const { identifier } of binding.references) {
            const callee = namespace ? identifier.parent : identifier
            if (
              namespace &&
              (callee.type !== 'MemberExpression' ||
                (callee.computed ? callee.property.value : callee.property.name) !== 'useComputed$')
            )
              continue
            const call = callee.parent
            if (call.type !== 'CallExpression' || call.callee !== callee) continue
            const callback = call.arguments[0]
            const defined = declaration(context, callback)
            if (callback?.async || defined?.async || defined?.init?.async) {
              context.report({ node: callback, messageId: 'async' })
            }
          }
        }
      },
    }
  },
}

const declarationNames = {
  meta: {
    type: 'suggestion',
    messages: {
      name: 'Use the project naming convention for this declaration.',
      hook: 'Name exported Qwik hooks useX.',
    },
  },
  create(context) {
    function check(node, pattern) {
      if (node.id?.type === 'Identifier' && !pattern.test(node.id.name)) {
        context.report({ node: node.id, messageId: 'name' })
      }
    }
    const pascal = /^[A-Z][A-Za-z0-9]*$/
    const binding = /^_?(?:[a-zA-Z][a-zA-Z0-9]*\$?|[A-Z][A-Z0-9_]*|\$)$/
    return {
      TSInterfaceDeclaration: (node) => check(node, pascal),
      TSTypeAliasDeclaration: (node) => check(node, pascal),
      FunctionDeclaration: (node) => check(node, binding),
      VariableDeclarator: (node) => check(node, binding),
      ImportDeclaration(node) {
        if (node.source.value !== '@builder.io/qwik') return
        const reported = new Set()
        for (const specifier of node.specifiers) {
          if (!/^use[A-Z]/.test(specifier.imported?.name ?? '')) continue
          const [variable] = context.sourceCode.getDeclaredVariables(specifier)
          for (const { identifier } of variable.references) {
            if (identifier.parent.type !== 'CallExpression' || identifier.parent.callee !== identifier) continue
            const fn = context.sourceCode
              .getAncestors(identifier)
              .reverse()
              .find((ancestor) =>
                ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(ancestor.type)
              )
            if (
              fn?.type !== 'FunctionDeclaration' ||
              fn.parent.type !== 'ExportNamedDeclaration' ||
              !fn.id ||
              /^use[A-Z]/.test(fn.id.name) ||
              reported.has(fn)
            )
              continue
            reported.add(fn)
            context.report({ node: fn.id, messageId: 'hook' })
          }
        }
      },
    }
  },
}

export default {
  meta: { name: 'jukebox' },
  rules: {
    'synchronous-computed': synchronousComputed,
    'declaration-names': declarationNames,
  },
}
