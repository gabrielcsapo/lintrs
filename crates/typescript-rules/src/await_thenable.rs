//! `await-thenable`: no awaiting values that are not promises.

use lintrs::native::{Fix, Rule, RuleContext, Suggestion, serde, type_has_flag, unparen};
use lintrs::ts::ast::{Kind, Node, NodeFlags};
use lintrs::ts::checker::{Checker, Type, TypeFlags, is_tuple_type_exported};
use lintrs::ts::core::P;

use crate::estree;
use crate::types::{
    constrained_type, has_well_known_symbol, is_builtin_like, is_never_awaitable,
    is_type_reference, union_parts,
};

#[derive(Default, serde::Deserialize)]
#[serde(
    crate = "lintrs::native::serde",
    default,
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub struct Options {
    allow_mixed_promise_arrays: bool,
}

pub struct AwaitThenable(Options);

impl From<Options> for AwaitThenable {
    fn from(options: Options) -> Self {
        Self(options)
    }
}

impl Rule for AwaitThenable {
    fn listens_to(&self, kind: Kind) -> bool {
        matches!(
            kind,
            Kind::AwaitExpression
                | Kind::CallExpression
                | Kind::ForOfStatement
                | Kind::VariableDeclarationList
        )
    }

    fn visit(&self, node: P<Node>, context: &mut RuleContext<'_>) {
        match node.kind() {
            Kind::AwaitExpression => check_await(node, context),
            Kind::CallExpression => self.check_aggregator(node, context),
            Kind::ForOfStatement => check_for_await(node, context),
            _ => check_await_using(node, context),
        }
    }
}

/// `await` at `start` and the space after it, up to a comment or token.
fn await_token(start: u32, context: &RuleContext<'_>) -> (u32, u32) {
    let end = start + "await".len() as u32;
    (
        start,
        estree::skip_whitespace(context.source_file.text(), end),
    )
}

fn suggestion(
    message_id: &str,
    desc: &str,
    (pos, end): (u32, u32),
    text: String,
) -> Vec<Suggestion> {
    vec![Suggestion {
        desc: desc.to_owned(),
        fix: Fix { pos, end, text },
        message_id: Some(message_id.to_owned()),
        data: None,
    }]
}

fn check_await(node: P<Node>, context: &mut RuleContext<'_>) {
    let operand = unparen(node.as_await_expression().expression());
    let ty = context.checker.get_type_at_location(operand);
    if !is_never_awaitable(context.checker, operand, ty) {
        return;
    }
    let text = context.source_file.text();
    let (start, after) = await_token(context.node_range(node).0, context);
    let first = estree::skip_trivia(text, start + "await".len() as u32);
    let fix = if estree::operand_needs_parentheses(node, first, context) {
        let (operand_start, operand_end) = context.node_range(operand);
        let kept = &text[after as usize..operand_start as usize];
        let operand_text = &text[operand_start as usize..operand_end as usize];
        ((start, operand_end), format!("{kept}({operand_text})"))
    } else {
        ((start, after), String::new())
    };
    context
        .report_with_id(
            node,
            "Unexpected `await` of a non-Promise (non-\"Thenable\") value.",
            "await",
            "AwaitExpression",
        )
        .suggestions = suggestion("removeAwait", "Remove unnecessary `await`.", fix.0, fix.1);
}

fn check_for_await(node: P<Node>, context: &mut RuleContext<'_>) {
    let statement = node.as_for_in_or_of_statement();
    let Some(modifier) = statement.await_modifier() else {
        return;
    };
    let ty = context
        .checker
        .get_type_at_location(unparen(statement.expression()));
    if type_has_flag(ty, TypeFlags::Any)
        || union_parts(&ty)
            .iter()
            .any(|&part| has_well_known_symbol(context.checker, part, "asyncIterator"))
    {
        return;
    }
    // The head: `for await (...)`.
    let close = estree::skip_trivia(
        context.source_file.text(),
        statement.expression().end() as u32,
    );
    let head = (context.node_range(node).0, close + 1);
    let token = await_token(context.node_range(modifier).0, context);
    let diagnostic = context.report_with_id(
        head,
        "Unexpected `for await...of` of a value that is not async iterable.",
        "forAwaitOfNonAsyncIterable",
        "",
    );
    // The original reports a location rather than a node.
    diagnostic.node_type = None;
    diagnostic.suggestions = suggestion(
        "convertToOrdinaryFor",
        "Convert to an ordinary `for...of` loop.",
        token,
        String::new(),
    );
}

fn check_await_using(node: P<Node>, context: &mut RuleContext<'_>) {
    if node.flags() & NodeFlags::BlockScoped != NodeFlags::AwaitUsing {
        return;
    }
    let declarations = node.as_variable_declaration_list().declarations().nodes();
    for declaration in declarations {
        let Some(initializer) = declaration.initializer().map(unparen) else {
            continue;
        };
        let ty = context.checker.get_type_at_location(initializer);
        if type_has_flag(ty, TypeFlags::Any)
            || union_parts(&ty)
                .iter()
                .any(|&part| has_well_known_symbol(context.checker, part, "asyncDispose"))
        {
            continue;
        }
        let token = await_token(context.node_range(node).0, context);
        let diagnostic = context.report_with_id(
            initializer,
            "Unexpected `await using` of a value that is not async disposable.",
            "awaitUsingOfNonAsyncDisposable",
            estree::node_type(initializer),
        );
        if declarations.len() == 1 {
            diagnostic.suggestions = suggestion(
                "removeAwait",
                "Remove unnecessary `await`.",
                token,
                String::new(),
            );
        }
    }
}

impl AwaitThenable {
    /// `Promise.all(values)` and the like, given values that are not promises.
    fn check_aggregator(&self, node: P<Node>, context: &mut RuleContext<'_>) {
        if !estree::is_call_syntax(node) {
            return;
        }
        let callee = estree::inner(node);
        if !estree::is_member(callee)
            || !matches!(
                estree::static_member_name(callee, context).as_deref(),
                Some("all" | "allSettled" | "race" | "any")
            )
        {
            return;
        }
        let object = constrained_type(context.checker, estree::inner(callee));
        if !is_builtin_like(
            context.checker,
            context.program,
            object,
            "PromiseConstructor",
        ) {
            return;
        }
        let Some(argument) = estree::arguments(node).first().copied().map(unparen) else {
            return;
        };
        if self.0.allow_mixed_promise_arrays && has_maybe_awaitable_value(context.checker, argument)
        {
            return;
        }
        if argument.kind() == Kind::ArrayLiteralExpression {
            for &element in argument.as_array_literal_expression().elements().nodes() {
                if element.kind() == Kind::OmittedExpression {
                    continue;
                }
                let element = unparen(element);
                let ty = constrained_type(context.checker, element);
                if is_always_non_awaitable(context.checker, element, ty) {
                    report_aggregator(element, context);
                }
            }
            return;
        }
        let ty = constrained_type(context.checker, argument);
        if is_invalid_aggregator_input(context.checker, argument, ty) {
            report_aggregator(argument, context);
        }
    }
}

fn report_aggregator(node: P<Node>, context: &mut RuleContext<'_>) {
    context.report_with_id(
        node,
        "Unexpected iterable of non-Promise (non-\"Thenable\") values passed to promise aggregator.",
        "invalidPromiseAggregatorInput",
        estree::node_type(node),
    );
}

fn is_always_non_awaitable(checker: &mut Checker, node: P<Node>, ty: P<Type>) -> bool {
    union_parts(&ty)
        .iter()
        .all(|&part| is_never_awaitable(checker, node, part))
}

fn has_maybe_awaitable_value(checker: &mut Checker, node: P<Node>) -> bool {
    let ty = constrained_type(checker, node);
    union_parts(&ty).iter().any(|&part| {
        value_types(checker, part)
            .iter()
            .any(|&value| !is_always_non_awaitable(checker, node, value))
    })
}

fn is_invalid_aggregator_input(checker: &mut Checker, node: P<Node>, ty: P<Type>) -> bool {
    // Values that are not iterable are already type errors.
    if !union_parts(&ty)
        .iter()
        .all(|&part| has_well_known_symbol(checker, part, "iterator"))
    {
        return false;
    }
    union_parts(&ty).iter().any(|&part| {
        value_types(checker, part).iter().any(|value| {
            union_parts(value)
                .iter()
                .any(|&t| is_never_awaitable(checker, node, t))
        })
    })
}

/// The types of the values in an array, a tuple or an `Iterable<...>`.
fn value_types(checker: &mut Checker, ty: P<Type>) -> Vec<P<Type>> {
    if is_tuple_type_exported(ty) {
        return checker.get_type_arguments_exported(ty).to_vec();
    }
    if checker.is_array_like_type_exported(ty) {
        return checker.get_number_index_type(ty).into_iter().collect();
    }
    if is_type_reference(ty) {
        return checker
            .get_type_arguments_exported(ty)
            .iter()
            .take(1)
            .copied()
            .collect();
    }
    Vec::new()
}
