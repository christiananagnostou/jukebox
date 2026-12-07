# /// script
# requires-python = ">=3.10"
# dependencies = ["tree-sitter==0.25.2", "tree-sitter-typescript==0.23.2", "tree-sitter-rust==0.24.0", "tree-sitter-javascript==0.25.0"]
# ///
"""Inventory source interfaces from the working tree or a Git revision, without building the app."""
import argparse
import csv
import io
import json
import posixpath
import re
import subprocess
import tarfile
from collections import Counter, defaultdict
from pathlib import Path

from tree_sitter import Language, Parser
import tree_sitter_javascript as js
import tree_sitter_rust as rust
import tree_sitter_typescript as ts

PARSERS = {ext: Parser(Language(grammar())) for ext, grammar in {
    '.ts': ts.language_typescript, '.tsx': ts.language_tsx, '.rs': rust.language,
    '.mjs': js.language, '.js': js.language,
}.items()}
FUNCTIONS = {'function_declaration', 'function_expression', 'arrow_function', 'method_definition',
             'generator_function', 'generator_function_declaration', 'function_item', 'closure_expression'}
SCHEMAS = {
    'files': ['scope', 'module', 'file', 'bytes'],
    'functions': ['scope', 'module', 'file', 'line', 'name', 'inputs'],
    'components': ['scope', 'module', 'file', 'line', 'name', 'props', 'fields'],
    'jsx': ['scope', 'module', 'file', 'line', 'target', 'explicit', 'spreads', 'fields'],
    'calls': ['scope', 'module', 'file', 'line', 'target', 'arguments'],
    'imports': ['scope', 'module', 'file', 'line', 'kind', 'specifier'],
    'edges': ['scope', 'module', 'file', 'line', 'kind', 'dependency'],
    'modules': ['module', 'files', 'named_functions', 'parameter_slots', 'functions_5_plus',
                'components', 'declared_props', 'jsx_sites', 'explicit_jsx_inputs',
                'outgoing_source_modules', 'incoming_source_modules'],
}


def sources(ref):
    if ref:
        archive = subprocess.check_output(['git', 'archive', ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            for entry in tar:
                if entry.isfile() and Path(entry.name).suffix in PARSERS:
                    yield entry.name, tar.extractfile(entry).read()
    else:
        for path in subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0'):
            if Path(path).suffix in PARSERS and Path(path).is_file():
                yield path, Path(path).read_bytes()


def scope(path):
    if (path.startswith('tests/') or '/tests/' in path or re.search(r'\.(?:test|spec)\.', path)
            or path.endswith(('_tests.rs', '/performance.rs', '_performance.rs'))):
        return 'test'
    if path.endswith('.d.ts'):
        return 'types'
    if path.startswith(('src/', 'src-tauri/src/')):
        return 'app'
    return 'tooling'


def module(path):
    parts = Path(path).parts
    if parts[:2] == ('src-tauri', 'src'):
        return 'native/' + ('jellyfin' if parts[2].startswith('jellyfin') else Path(parts[2]).stem)
    if parts[0] == 'src':
        return '/'.join(parts[1:3]) if parts[1] == 'components' and len(parts) > 3 else 'web/' + parts[1]
    return parts[0]


def text(node):
    return node.text.decode() if node else ''


def children(node):
    return [n for n in node.named_children if n.type not in ('comment', 'line_comment', 'block_comment', 'attribute_item')] if node else []


def walk(node):
    yield node
    for child in node.named_children:
        yield from walk(child)


def rust_test(node):
    sibling = node.prev_named_sibling
    while sibling and sibling.type in {'attribute_item', 'line_comment', 'block_comment'}:
        if re.fullmatch(r'#\[\s*(?:cfg\(\s*test\s*\)|(?:tokio::)?test(?:\(.*\))?)\s*\]', text(sibling), re.S):
            return True
        sibling = sibling.prev_named_sibling
    return False


def binding(node, path):
    name = text(node.child_by_field_name('name'))
    if name:
        return name
    parent = node.parent
    if parent and parent.type == 'arguments':
        call = parent.parent
        if text(call.child_by_field_name('function')) not in {'$', 'component$'}:
            return ''
        parent = call.parent
    if parent and parent.type in {'variable_declarator', 'pair'}:
        return text(parent.child_by_field_name('name') or parent.child_by_field_name('key'))
    if parent and parent.type == 'export_statement':
        return Path(path).stem + ' (default)'
    return ''


def prop_fields(node, aliases, seen=frozenset()):
    if not node:
        return None
    if node.type in {'type_annotation', 'type_arguments', 'parenthesized_type'}:
        return prop_fields(children(node)[0], aliases, seen)
    if node.type == 'type_identifier' and text(node) not in seen:
        return prop_fields(aliases.get(text(node)), aliases, seen | {text(node)})
    if node.type in {'object_type', 'interface_body'}:
        fields = children(node)
        if all(n.type in {'property_signature', 'method_signature'} for n in fields):
            return {text(n.child_by_field_name('name')) for n in fields}
    if node.type in {'intersection_type', 'union_type', 'interface_declaration', 'extends_type_clause'}:
        parts = children(node) if node.type != 'interface_declaration' else [
            n for n in children(node) if n.type in {'extends_type_clause', 'interface_body'}]
        sets = [prop_fields(n, aliases, seen) for n in parts]
        if all(s is not None for s in sets):
            return set().union(*sets)
    return None


def inventory(path, data, tables):
    root = PARSERS[Path(path).suffix].parse(data).root_node
    if root.has_error:
        errors = [n for n in walk(root) if n.is_error or n.is_missing]
        raise ValueError(f'{path}:{errors[0].start_point.row + 1}: unsupported syntax')
    aliases = {}
    for node in root.named_children:
        decl = node.child_by_field_name('declaration') if node.type == 'export_statement' else node
        if decl and decl.type in {'type_alias_declaration', 'interface_declaration'}:
            aliases[text(decl.child_by_field_name('name'))] = decl.child_by_field_name('value') or decl
    area, group = scope(path), module(path)
    tables['files'].append([area, group, path, len(data)])
    pending = [(root, area)]
    while pending:
        node, area = pending.pop()
        if path.endswith('.rs') and node.type in {'mod_item', 'function_item', 'impl_item'} and rust_test(node):
            area = 'test'
        pending.extend((child, area) for child in reversed(node.named_children))
        loc = [area, group, path, node.start_point.row + 1]
        field = node.child_by_field_name
        if node.type in FUNCTIONS:
            name = binding(node, path)
            args = children(field('parameters')) if field('parameters') else ([field('parameter')] if field('parameter') else [])
            args = [arg for arg in args if arg.type != 'self_parameter']
            tables['functions'].append([*loc, name, len(args)])
            if path.endswith('.tsx') and name:
                call = node.parent.parent if node.parent and node.parent.type == 'arguments' else None
                qwik = call and text(call.child_by_field_name('function')) == 'component$'
                if qwik or (name[0].isupper() and any(n.type in {'jsx_element', 'jsx_self_closing_element', 'jsx_fragment'} for n in walk(node))):
                    annotation = (call.child_by_field_name('type_arguments') if qwik else None) or (args[0].child_by_field_name('type') if args else None)
                    fields = prop_fields(annotation, aliases) if args or annotation else set()
                    tables['components'].append([*loc, name, len(fields) if fields is not None else None, ','.join(sorted(fields or []))])
        elif node.type in {'jsx_opening_element', 'jsx_self_closing_element'}:
            target = text(field('name'))
            if target and target[0].isupper():
                attrs = node.children_by_field_name('attribute')
                fields = [text(a.named_children[0]) for a in attrs if a.type == 'jsx_attribute']
                fields = [f for f in fields if f not in {'key', 'q:slot'}]
                tables['jsx'].append([*loc, target, len(fields), sum(a.type == 'jsx_expression' for a in attrs), ','.join(fields)])
        elif node.type == 'call_expression':
            callee = field('function')
            target = callee.child_by_field_name('property') or callee.child_by_field_name('field') or callee
            tables['calls'].append([*loc, text(target).split('::')[-1], len(children(field('arguments')))])
            if text(callee) == 'import' and field('arguments').named_child_count == 1:
                arg = field('arguments').named_children[0]
                if arg.type == 'string':
                    tables['imports'].append([*loc, 'dynamic', text(arg)[1:-1]])
        elif node.type in {'import_statement', 'export_statement'} and field('source'):
            tables['imports'].append([*loc, node.type.split('_')[0], text(field('source'))[1:-1]])
        elif node.type == 'mod_item' and not field('body'):
            relative = ''
            attribute = node.prev_named_sibling
            while attribute and attribute.type == 'attribute_item':
                override = re.fullmatch(r'#\[path\s*=\s*"([^"]+)"\]', text(attribute))
                if override:
                    relative = override[1]
                    break
                attribute = attribute.prev_named_sibling
            module_path = Path(path)
            if not relative:
                directory = '' if module_path.stem in ('main', 'lib', 'mod') else module_path.stem + '/'
                relative = directory + text(field('name')) + '.rs'
            tables['imports'].append([*loc, 'mod', './' + relative])


def internal_edges(tables):
    paths = {row[2] for row in tables['files']}
    for area, group, path, line, kind, specifier in tables['imports']:
        if specifier.startswith('~/'):
            base = 'src/' + specifier[2:]
        elif specifier.startswith('.'):
            base = posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier))
        else:
            continue
        if kind == 'mod':
            candidates = [base, base.removesuffix('.rs') + '/mod.rs']
        else:
            stem = base.removesuffix('.js')
            candidates = [base]
            for suffix in ['.ts', '.tsx', '.js', '.mjs', '.d.ts']:
                candidates.extend([stem + suffix, base + '/index' + suffix])
        target = next((name for name in candidates if name in paths), None)
        if target:
            yield [area, group, path, line, kind, target]


def production_modules(app):
    groups = {row[2]: row[1] for row in app['files']}
    dependencies = defaultdict(set)
    for source_scope, source, path, line, kind, target in app['edges']:
        if target in groups and source != groups[target]:
            dependencies[source].add(groups[target])
    for group in sorted(set(groups.values())):
        functions = [r[5] for r in app['functions'] if r[1] == group and r[4]]
        props = [r[5] for r in app['components'] if r[1] == group]
        sites = [r[5] for r in app['jsx'] if r[1] == group]
        yield [group, sum(g == group for g in groups.values()), len(functions), sum(functions),
               sum(n >= 5 for n in functions), len(props), sum(n or 0 for n in props),
               len(sites), sum(sites), ','.join(sorted(dependencies[group])),
               ','.join(sorted(source for source, targets in dependencies.items() if group in targets))]


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--ref', help='Git tree to measure (default: tracked working files)')
    cli.add_argument('--out', type=Path, help='Write full CSV inventories to this directory')
    args = cli.parse_args()
    tables = defaultdict(list)
    for path, data in sources(args.ref):
        inventory(path, data, tables)
    tables['edges'] = list(internal_edges(tables))
    app = {k: [r for r in rows if r[0] == 'app'] for k, rows in tables.items()}
    tables['modules'] = list(production_modules(app))
    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)
        for name, header in SCHEMAS.items():
            with (args.out / (name + '.csv')).open('w', newline='') as out:
                writer = csv.writer(out)
                writer.writerow(header)
                writer.writerows(sorted(tables[name]))
    summary = {
        'files_by_scope': dict(Counter(row[0] for row in tables['files'])),
        'named_functions_by_inputs': dict(sorted(Counter(r[5] for r in app['functions'] if r[4]).items())),
        'anonymous_functions': sum(not r[4] for r in app['functions']),
        'components_by_props': dict(Counter(str(r[5]) for r in app['components'])),
        'explicit_jsx_inputs': sum(r[5] for r in app['jsx']),
        'jsx_spreads': sum(r[6] for r in app['jsx']),
        'declared_component_props': sum(r[5] or 0 for r in app['components']),
        'unresolved_component_types': sum(r[5] is None for r in app['components']),
    }
    output = json.dumps(summary, indent=2)
    if args.out:
        (args.out / 'summary.json').write_text(output + '\n')
    print(output)


if __name__ == '__main__':
    main()
