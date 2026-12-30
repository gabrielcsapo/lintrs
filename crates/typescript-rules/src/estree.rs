//! TypeScript's tree seen as the ESTree one typescript-eslint's rules walk:
//! parentheses are not nodes, and an optional chain is wrapped in a
//! `ChainExpression`.

use lintrs::native::{RuleContext, estree_parent, unparen};
use lintrs::ts::ast::{self, Kind, Node, NodeFlags};
use lintrs::ts::core::P;
use lintrs::ts::scanner;

/// Whether `node` is a link that can continue an optional chain.
fn is_link(node: P<Node>) -> bool {
    matches!(
        node.kind(),
        Kind::PropertyAccessExpression
            | Kind::ElementAccessExpression
            | Kind::CallExpression
            | Kind::NonNullExpression
    )
}

/// The `?.` of this link.
pub fn question_dot(node: P<Node>) -> Option<P<Node>> {
    match node.kind() {
        Kind::PropertyAccessExpression => node.as_property_access_expression().question_dot_token(),
        Kind::ElementAccessExpression => node.as_element_access_expression().question_dot_token(),
        Kind::CallExpression => node.as_call_expression().question_dot_token(),
        _ => None,
    }
}

fn in_chain(mut node: P<Node>) -> bool {
    while is_link(node) {
        if question_dot(node).is_some() {
            return true;
        }
        match node.expression() {
            Some(inner) => node = inner,
            None => return false,
        }
    }
    false
}

/// Whether ESTree wraps `node` in a `ChainExpression`: it ends an optional
/// chain. Parentheses end one too.
pub fn is_chain(node: P<Node>) -> bool {
    in_chain(node)
        && !node
            .parent()
            .is_some_and(|parent| is_link(parent) && parent.expression() == Some(node))
}

pub fn is_member(node: P<Node>) -> bool {
    matches!(
        node.kind(),
        Kind::PropertyAccessExpression | Kind::ElementAccessExpression
    ) && !is_chain(node)
}

/// A call, without `import()`, which ESTree calls an `ImportExpression`.
pub fn is_call_syntax(node: P<Node>) -> bool {
    node.kind() == Kind::CallExpression
        && node
            .expression()
            .is_some_and(|callee| callee.kind() != Kind::ImportKeyword)
}

pub fn is_call(node: P<Node>) -> bool {
    is_call_syntax(node) && !is_chain(node)
}

/// The object of a member expression or the callee of a call.
pub fn inner(node: P<Node>) -> P<Node> {
    unparen(node.expression().expect("a chain link has an expression"))
}

/// The key of a computed member expression.
pub fn computed_property(node: P<Node>) -> Option<P<Node>> {
    (node.kind() == Kind::ElementAccessExpression)
        .then(|| unparen(node.as_element_access_expression().argument_expression()))
}

pub fn is_literal(node: P<Node>) -> bool {
    matches!(
        node.kind(),
        Kind::StringLiteral
            | Kind::NumericLiteral
            | Kind::BigIntLiteral
            | Kind::RegularExpressionLiteral
            | Kind::TrueKeyword
            | Kind::FalseKeyword
            | Kind::NullKeyword
    )
}

/// The operator of `left operator right`, whichever ESTree node that is.
pub fn operator(node: P<Node>) -> Option<Kind> {
    (node.kind() == Kind::BinaryExpression)
        .then(|| node.as_binary_expression().operator_token().kind())
}

pub fn is_logical(node: P<Node>) -> bool {
    matches!(
        operator(node),
        Some(Kind::AmpersandAmpersandToken | Kind::BarBarToken | Kind::QuestionQuestionToken)
    )
}

pub fn arguments(node: P<Node>) -> &'static [P<Node>] {
    node.as_call_expression().arguments().nodes()
}

/// ESTree's name for an expression, reported as a message's `nodeType`.
pub fn node_type(node: P<Node>) -> &'static str {
    if is_chain(node) {
        return "ChainExpression";
    }
    if is_literal(node) {
        return "Literal";
    }
    match node.kind() {
        Kind::Identifier => "Identifier",
        Kind::ThisKeyword => "ThisExpression",
        Kind::SuperKeyword => "Super",
        Kind::PropertyAccessExpression | Kind::ElementAccessExpression => "MemberExpression",
        Kind::CallExpression if is_call_syntax(node) => "CallExpression",
        Kind::CallExpression => "ImportExpression",
        Kind::NewExpression => "NewExpression",
        Kind::AwaitExpression => "AwaitExpression",
        Kind::YieldExpression => "YieldExpression",
        Kind::ArrowFunction => "ArrowFunctionExpression",
        Kind::FunctionExpression => "FunctionExpression",
        Kind::ClassExpression => "ClassExpression",
        Kind::ObjectLiteralExpression => "ObjectExpression",
        Kind::ArrayLiteralExpression => "ArrayExpression",
        Kind::SpreadElement => "SpreadElement",
        Kind::ConditionalExpression => "ConditionalExpression",
        Kind::TemplateExpression | Kind::NoSubstitutionTemplateLiteral => "TemplateLiteral",
        Kind::TaggedTemplateExpression => "TaggedTemplateExpression",
        Kind::NonNullExpression => "TSNonNullExpression",
        Kind::AsExpression => "TSAsExpression",
        Kind::SatisfiesExpression => "TSSatisfiesExpression",
        Kind::TypeAssertionExpression => "TSTypeAssertion",
        Kind::ExpressionWithTypeArguments => "TSInstantiationExpression",
        Kind::MetaProperty => "MetaProperty",
        Kind::JsxElement | Kind::JsxSelfClosingElement => "JSXElement",
        Kind::JsxFragment => "JSXFragment",
        Kind::PostfixUnaryExpression => "UpdateExpression",
        Kind::PrefixUnaryExpression => match node.as_prefix_unary_expression().operator {
            Kind::PlusPlusToken | Kind::MinusMinusToken => "UpdateExpression",
            _ => "UnaryExpression",
        },
        Kind::TypeOfExpression | Kind::VoidExpression | Kind::DeleteExpression => "UnaryExpression",
        Kind::BinaryExpression => match operator(node) {
            Some(Kind::CommaToken) => "SequenceExpression",
            Some(operator) if ast::is_assignment_operator(operator) => "AssignmentExpression",
            _ if is_logical(node) => "LogicalExpression",
            _ => "BinaryExpression",
        },
        _ => "Expression",
    }
}

/// The name a member expression reads, when it can be known without types:
/// `x.name`, `x["name"]`, or `x[key]` where `key` is a constant.
pub fn static_member_name(node: P<Node>, context: &mut RuleContext<'_>) -> Option<String> {
    match computed_property(node) {
        Some(key) => static_string(key, context, 0),
        None => Some(
            node.as_property_access_expression()
                .name()
                .text()
                .trim_start_matches('#')
                .to_owned(),
        ),
    }
}

// Covers the forms `@eslint-community/eslint-utils`' getStaticValue can turn
// into a method name in practice, not every expression it evaluates.
fn static_string(node: P<Node>, context: &mut RuleContext<'_>, depth: u8) -> Option<String> {
    let node = unparen(node);
    if depth > 16 {
        return None;
    }
    match node.kind() {
        Kind::StringLiteral | Kind::NoSubstitutionTemplateLiteral => Some(node.text().to_owned()),
        Kind::AsExpression
        | Kind::SatisfiesExpression
        | Kind::TypeAssertionExpression
        | Kind::NonNullExpression => static_string(node.expression()?, context, depth + 1),
        Kind::BinaryExpression if operator(node) == Some(Kind::PlusToken) => {
            let binary = node.as_binary_expression();
            let left = static_string(binary.left(), context, depth + 1)?;
            Some(left + &static_string(binary.right(), context, depth + 1)?)
        }
        Kind::Identifier => {
            let symbol = context.checker.get_symbol_at_location_exported(node)?;
            let [declaration] = symbol.declarations() else {
                return None;
            };
            if declaration.kind() != Kind::VariableDeclaration
                || !declaration
                    .parent()
                    .is_some_and(|list| list.flags().intersects(NodeFlags::Const))
                || declaration.name()?.kind() != Kind::Identifier
            {
                return None;
            }
            static_string(declaration.initializer()?, context, depth + 1)
        }
        _ => None,
    }
}

/// The start of the token or comment at or after `position`.
pub fn skip_whitespace(text: &str, position: u32) -> u32 {
    let rest = &text[position as usize..];
    let blank = rest
        .find(|c: char| !(c.is_whitespace() || c == '\u{feff}'))
        .unwrap_or(rest.len());
    position + blank as u32
}

/// The start of the token at or after `position`.
pub fn skip_trivia(text: &'static str, position: u32) -> u32 {
    scanner::skip_trivia(text, position as i32).max(0) as u32
}

/// Whether removing the `await` before `operand` would make it start a
/// statement or an arrow function's body, where `{`, `class` and `function`
/// mean something else.
pub fn operand_needs_parentheses(
    node: P<Node>,
    operand_start: u32,
    context: &RuleContext<'_>,
) -> bool {
    let rest = &context.source_file.text()[operand_start as usize..];
    let word = |keyword: &str| {
        rest.strip_prefix(keyword).is_some_and(|after| {
            !after.starts_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$')
        })
    };
    if rest.starts_with('{') && starts_arrow_body(node, context) {
        return true;
    }
    (rest.starts_with('{') || word("class") || word("function")) && starts_statement(node, context)
}

fn starts_arrow_body(node: P<Node>, context: &RuleContext<'_>) -> bool {
    let start = context.node_range(node).0;
    let mut current = node;
    while let Some(parent) = current.parent() {
        if parent.kind() == Kind::ParenthesizedExpression {
            return false;
        }
        if parent.kind() == Kind::ArrowFunction && parent.body() == Some(current) {
            return true;
        }
        if context.node_range(parent).0 != start {
            return false;
        }
        current = parent;
    }
    false
}

fn starts_statement(node: P<Node>, context: &RuleContext<'_>) -> bool {
    let start = context.node_range(node).0;
    let mut current = node;
    while let Some(parent) = estree_parent(current) {
        if context.node_range(parent).0 != start {
            return false;
        }
        if parent.kind() == Kind::ExpressionStatement {
            return true;
        }
        current = parent;
    }
    false
}
