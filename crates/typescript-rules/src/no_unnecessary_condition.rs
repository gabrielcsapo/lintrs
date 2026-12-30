//! `no-unnecessary-condition`: no conditions whose type decides them.

use lintrs::native::{
    Fix, Location, Position, Rule, RuleContext, Suggestion, estree_parent, serde, type_has_flag,
    unparen,
};
use lintrs::ts::ast::{self, Kind, Node, SymbolFlags};
use lintrs::ts::checker::{
    Checker, LiteralValue, Type, TypeFlags, TypePredicateKind, is_tuple_type_exported,
};
use lintrs::ts::core::jsnum;
use lintrs::ts::core::{P, Tristate};

use crate::estree::{
    self, computed_property, is_call, is_call_syntax, is_chain, is_logical, is_member, operator,
};
use crate::types::{
    all_call_signatures, boolean_literal, call_signatures, constrained_type, intersection_parts,
    is_nullable, is_possibly_falsy, is_possibly_truthy, literal_value, type_name, union_parts,
};

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(crate = "lintrs::native::serde", rename_all = "kebab-case")]
enum LoopConditions {
    Always,
    Never,
    OnlyAllowedLiterals,
}

#[derive(serde::Deserialize)]
#[serde(crate = "lintrs::native::serde", untagged)]
enum LoopConditionsOption {
    Flag(bool),
    Named(LoopConditions),
}

#[derive(Default, serde::Deserialize)]
#[serde(crate = "lintrs::native::serde", default, rename_all = "camelCase")]
pub struct Options {
    allow_constant_loop_conditions: Option<LoopConditionsOption>,
    allow_rule_to_run_without_strict_null_checks_i_know_what_i_am_doing: bool,
    check_type_predicates: bool,
}

pub struct NoUnnecessaryCondition {
    loops: LoopConditions,
    allow_loose_null_checks: bool,
    check_type_predicates: bool,
}

impl From<Options> for NoUnnecessaryCondition {
    fn from(options: Options) -> Self {
        Self {
            loops: match options.allow_constant_loop_conditions {
                Some(LoopConditionsOption::Flag(true)) => LoopConditions::Always,
                Some(LoopConditionsOption::Named(named)) => named,
                Some(LoopConditionsOption::Flag(false)) | None => LoopConditions::Never,
            },
            allow_loose_null_checks: options
                .allow_rule_to_run_without_strict_null_checks_i_know_what_i_am_doing,
            check_type_predicates: options.check_type_predicates,
        }
    }
}

const ALWAYS_FALSY: (&str, &str) = (
    "alwaysFalsy",
    "Unnecessary conditional, value is always falsy.",
);
const ALWAYS_TRUTHY: (&str, &str) = (
    "alwaysTruthy",
    "Unnecessary conditional, value is always truthy.",
);
const NEVER: (&str, &str) = ("never", "Unnecessary conditional, value is `never`.");

impl Rule for NoUnnecessaryCondition {
    fn initialize(&self, context: &mut RuleContext<'_>) {
        if strict_null_checks(context) || self.allow_loose_null_checks {
            return;
        }
        let start = Position { line: 0, column: 0 };
        let diagnostic = context.report_at_location(
            Location { start, end: Some(start) },
            "This rule requires the `strictNullChecks` compiler option to be turned on to function correctly.",
        );
        diagnostic.message_id = Some("noStrictNullCheck".to_owned());
    }

    fn listens_to(&self, kind: Kind) -> bool {
        matches!(
            kind,
            Kind::BinaryExpression
                | Kind::CallExpression
                | Kind::ConditionalExpression
                | Kind::DoStatement
                | Kind::ElementAccessExpression
                | Kind::ForStatement
                | Kind::IfStatement
                | Kind::PropertyAccessExpression
                | Kind::CaseClause
                | Kind::WhileStatement
        )
    }

    fn visit(&self, node: P<Node>, context: &mut RuleContext<'_>) {
        match node.kind() {
            Kind::BinaryExpression => check_binary(node, context),
            Kind::CallExpression if is_call_syntax(node) => {
                self.check_call(node, context);
                check_optional(node, context);
            }
            Kind::PropertyAccessExpression | Kind::ElementAccessExpression => {
                check_optional(node, context)
            }
            Kind::ConditionalExpression => {
                check_condition(node.as_conditional_expression().condition(), context);
            }
            Kind::IfStatement => check_condition(node.as_if_statement().expression(), context),
            Kind::DoStatement => {
                self.check_loop(Some(node.as_do_statement().expression()), context)
            }
            Kind::WhileStatement => {
                self.check_loop(Some(node.as_while_statement().expression()), context)
            }
            Kind::ForStatement => self.check_loop(node.as_for_statement().condition(), context),
            Kind::CaseClause => check_case(node, context),
            _ => {}
        }
    }
}

/// `strict` is on by default in TypeScript 7, whose checker this is, but the
/// rule reads the defaults of the project's own version, which the host passes.
fn strict_null_checks(context: &RuleContext<'_>) -> bool {
    let options = context.program.options();
    if options.strict == Tristate::Unknown && options.strict_null_checks == Tristate::Unknown {
        return context.options["strictByDefault"] != false;
    }
    options.get_strict_option_value(options.strict_null_checks)
}

fn unchecked_indexed_access(context: &RuleContext<'_>) -> bool {
    context
        .program
        .options()
        .no_unchecked_indexed_access
        .is_true()
        && strict_null_checks(context)
}

fn report(node: P<Node>, (id, message): (&str, &str), context: &mut RuleContext<'_>) {
    context.report_with_id(node, message, id, estree::node_type(node));
}

/// `any`, `unknown` or a naked type variable: the condition may matter.
fn is_undecided(ty: P<Type>) -> bool {
    type_has_flag(
        ty,
        TypeFlags::AnyOrUnknown | TypeFlags::TypeVariable | TypeFlags::Conditional,
    )
}

fn check_binary(node: P<Node>, context: &mut RuleContext<'_>) {
    let binary = node.as_binary_expression();
    let left = unparen(binary.left());
    match operator(node).unwrap() {
        Kind::AmpersandAmpersandToken
        | Kind::BarBarToken
        | Kind::AmpersandAmpersandEqualsToken
        | Kind::BarBarEqualsToken => check_condition(left, context),
        Kind::QuestionQuestionToken | Kind::QuestionQuestionEqualsToken => {
            check_nullish(left, context)
        }
        kind => {
            if let Some(comparison) = Comparison::of(kind) {
                check_comparison(node, left, unparen(binary.right()), comparison, context);
            }
        }
    }
}

fn check_case(node: P<Node>, context: &mut RuleContext<'_>) {
    let test = unparen(
        node.as_case_or_default_clause()
            .expression()
            .expect("a case has a test"),
    );
    let switch = node
        .parent()
        .and_then(|block| block.parent())
        .expect("a case is in a switch");
    let discriminant = unparen(switch.as_switch_statement().expression());
    check_comparison(test, discriminant, test, Comparison::StrictEqual, context);
}

fn check_condition(node: P<Node>, context: &mut RuleContext<'_>) {
    let node = unparen(node);
    check_node(node, false, node, context);
}

fn check_node(
    expression: P<Node>,
    negated: bool,
    reported: P<Node>,
    context: &mut RuleContext<'_>,
) {
    if expression.kind() == Kind::PrefixUnaryExpression
        && expression.as_prefix_unary_expression().operator == Kind::ExclamationToken
    {
        let operand = unparen(expression.as_prefix_unary_expression().operand());
        return check_node(operand, !negated, reported, context);
    }
    // An index signature's type leaves out that the element may be missing.
    if !unchecked_indexed_access(context) && is_array_index(expression, context) {
        return;
    }
    // The left side of a logical expression is checked on its own.
    if is_logical(expression) && operator(expression) != Some(Kind::QuestionQuestionToken) {
        if is_only_used_for_truthiness(expression) {
            check_condition(expression.as_binary_expression().right(), context);
        }
        return;
    }
    let ty = constrained_type(context.checker, expression);
    if is_undecided(ty) {
        return;
    }
    let message = if type_has_flag(ty, TypeFlags::Never) {
        NEVER
    } else if !is_possibly_truthy(ty) {
        if negated { ALWAYS_TRUTHY } else { ALWAYS_FALSY }
    } else if !is_possibly_falsy(ty) {
        if negated { ALWAYS_FALSY } else { ALWAYS_TRUTHY }
    } else {
        return;
    };
    report(reported, message, context);
}

fn is_only_used_for_truthiness(node: P<Node>) -> bool {
    let Some(parent) = estree_parent(node) else {
        return false;
    };
    let is = |part: P<Node>| unparen(part) == node;
    match parent.kind() {
        Kind::ConditionalExpression => is(parent.as_conditional_expression().condition()),
        Kind::DoStatement => is(parent.as_do_statement().expression()),
        Kind::ForStatement => parent.as_for_statement().condition().is_some_and(is),
        Kind::IfStatement => is(parent.as_if_statement().expression()),
        Kind::WhileStatement => is(parent.as_while_statement().expression()),
        Kind::PrefixUnaryExpression => {
            parent.as_prefix_unary_expression().operator == Kind::ExclamationToken
        }
        _ if is_logical(parent) => {
            (operator(parent) == Some(Kind::AmpersandAmpersandToken)
                && is(parent.as_binary_expression().left()))
                || is_only_used_for_truthiness(parent)
        }
        _ => false,
    }
}

fn check_nullish(node: P<Node>, context: &mut RuleContext<'_>) {
    let ty = constrained_type(context.checker, node);
    if is_undecided(ty) {
        return;
    }
    let nullish = |part: &P<Type>| {
        part.flags()
            .intersects(TypeFlags::Undefined | TypeFlags::Null | TypeFlags::Void)
    };
    if type_has_flag(ty, TypeFlags::Never) {
        report(node, NEVER, context);
    } else if !union_parts(&ty).iter().any(nullish)
        && !(is_member(node) && is_nullable_member(node, context))
    {
        let index = !unchecked_indexed_access(context)
            && (is_array_index(node, context)
                || (is_chain(node)
                    && node.kind() != Kind::NonNullExpression
                    && has_optional_array_index(node, context)));
        if !index {
            report(
                node,
                (
                    "neverNullish",
                    "Unnecessary conditional, expected left-hand side of `??` operator to be possibly null or undefined.",
                ),
                context,
            );
        }
    } else if union_parts(&ty)
        .iter()
        .all(|part| part.flags().intersects(TypeFlags::Nullable))
        && !has_possibly_non_nullish_property(node, context)
    {
        report(
            node,
            (
                "alwaysNullish",
                "Unnecessary conditional, left-hand side of `??` operator is always `null` or `undefined`.",
            ),
            context,
        );
    }
}

/// `array[index]`, or `tuple[index]` unless the index is a literal.
fn is_array_index(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    if !is_member(node) {
        return false;
    }
    let Some(property) = computed_property(node) else {
        return false;
    };
    let object = constrained_type(context.checker, estree::inner(node));
    union_parts(&object)
        .iter()
        .any(|&part| context.checker.is_array_type_exported(part))
        || (!estree::is_literal(property)
            && union_parts(&object)
                .iter()
                .any(|&part| is_tuple_type_exported(part)))
}

/// Whether an optional link of the chain follows an array index: the index may
/// be out of bounds, which the types after it do not show.
fn has_optional_array_index(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    let inner = estree::inner(node);
    if estree::question_dot(node).is_some() && is_array_index(inner, context) {
        return true;
    }
    (is_member(inner) || is_call(inner)) && has_optional_array_index(inner, context)
}

fn is_nullable_member(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    let checker = &mut *context.checker;
    let object = checker.get_type_at_location(estree::inner(node));
    if let Some(property) = computed_property(node) {
        let key = checker.get_type_at_location(property);
        return is_nullable_property(checker, object, key);
    }
    let name = node.as_property_access_expression().name().text();
    checker
        .get_properties_of_type_exported(object)
        .iter()
        .find(|property| ast::symbol_name(**property) == name)
        .is_some_and(|property| property.flags().intersects(SymbolFlags::Optional))
}

fn is_nullable_property(checker: &mut Checker, object: P<Type>, key: P<Type>) -> bool {
    if key.flags().intersects(TypeFlags::Union) {
        return key
            .types()
            .iter()
            .any(|&part| is_nullable_property(checker, object, part));
    }
    if let Some(name) = property_key(key)
        && let Some(ty) = checker.get_type_of_property_of_type_exported(object, &name)
    {
        return is_nullable(ty);
    }
    let name = type_name(checker, key);
    checker
        .get_index_infos_of_type_exported(object)
        .iter()
        .any(|info| {
            info.key_type
                .get()
                .is_some_and(|key| type_name(checker, key) == name)
        })
}

/// The property a string or number literal type names.
fn property_key(ty: P<Type>) -> Option<String> {
    match literal_value(ty) {
        Some(LiteralValue::String(text)) => Some(text.to_owned()),
        Some(LiteralValue::Number(number)) => Some(number.to_string()),
        _ => None,
    }
}

fn has_possibly_non_nullish_property(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    if !is_member(node) {
        return false;
    }
    let Some(property) = computed_property(node) else {
        return false;
    };
    let checker = &mut *context.checker;
    let object = constrained_type(checker, estree::inner(node));
    let keys = constrained_type(checker, property);
    let mut found = false;
    for &key in union_parts(&keys) {
        let Some(ty) = property_key(key)
            .and_then(|name| checker.get_type_of_property_of_type_exported(object, &name))
        else {
            return false;
        };
        found |= union_parts(&ty).iter().any(|part| {
            !part
                .flags()
                .intersects(TypeFlags::Undefined | TypeFlags::Null | TypeFlags::Void)
        });
    }
    found
}

fn check_comparison(
    node: P<Node>,
    left: P<Node>,
    right: P<Node>,
    comparison: Comparison,
    context: &mut RuleContext<'_>,
) {
    let checker = &mut *context.checker;
    let left = constrained_type(checker, left);
    let right = constrained_type(checker, right);
    if let (Some(left_value), Some(right_value)) = (Static::of(left), Static::of(right)) {
        let result = comparison.evaluate(&left_value, &right_value);
        let left = checker.type_to_string_exported(left);
        let right = checker.type_to_string_exported(right);
        let operator = comparison.text();
        let message = format!(
            "Unnecessary conditional, comparison is always {result}, since `{left} {operator} {right}` is {result}."
        );
        report(node, ("comparisonBetweenLiteralTypes", &message), context);
        return;
    }
    // TypeScript allows comparing with null and undefined whatever the types.
    if !strict_null_checks(context) {
        return;
    }
    let comparable = |ty: P<Type>, mut flags: TypeFlags| {
        flags |= TypeFlags::AnyOrUnknown | TypeFlags::TypeVariable | TypeFlags::Conditional;
        if matches!(comparison, Comparison::Equal | Comparison::NotEqual) {
            flags |= TypeFlags::Null | TypeFlags::Undefined | TypeFlags::Void;
        }
        type_has_flag(ty, flags)
    };
    let undefined = TypeFlags::Undefined | TypeFlags::Void;
    if (left.flags() == TypeFlags::Undefined && !comparable(right, undefined))
        || (right.flags() == TypeFlags::Undefined && !comparable(left, undefined))
        || (left.flags() == TypeFlags::Null && !comparable(right, TypeFlags::Null))
        || (right.flags() == TypeFlags::Null && !comparable(left, TypeFlags::Null))
    {
        report(
            node,
            (
                "noOverlapBooleanExpression",
                "Unnecessary conditional, the types have no overlap.",
            ),
            context,
        );
    }
}

impl NoUnnecessaryCondition {
    fn check_loop(&self, test: Option<P<Node>>, context: &mut RuleContext<'_>) {
        let Some(test) = test.map(unparen) else {
            return;
        };
        let allowed = match self.loops {
            LoopConditions::OnlyAllowedLiterals => match test.kind() {
                Kind::TrueKeyword | Kind::FalseKeyword => true,
                Kind::NumericLiteral => matches!(jsnum::from_string(test.text()).0, 0.0 | 1.0),
                _ => false,
            },
            LoopConditions::Always => {
                boolean_literal(constrained_type(context.checker, test)) == Some(true)
            }
            LoopConditions::Never => false,
        };
        if !allowed {
            check_condition(test, context);
        }
    }

    fn check_call(&self, node: P<Node>, context: &mut RuleContext<'_>) {
        if self.check_type_predicates {
            check_predicate(node, context);
        }
        let Some(callback) = estree::arguments(node).first().copied().map(unparen) else {
            return;
        };
        if is_array_method_with_predicate(node, context) {
            check_callback(callback, context);
        }
    }
}

/// Calls of type guards and assertion functions.
fn check_predicate(node: P<Node>, context: &mut RuleContext<'_>) {
    // What follows a spread cannot be matched to a parameter.
    let arguments = estree::arguments(node);
    let known = arguments
        .iter()
        .position(|argument| argument.kind() == Kind::SpreadElement)
        .unwrap_or(arguments.len());
    if known == 0 {
        return;
    }
    let signature = context.checker.get_resolved_signature_exported(node);
    let Some(predicate) = context
        .checker
        .get_type_predicate_of_signature_exported(signature)
    else {
        return;
    };
    let kind = predicate.kind.get();
    let asserts = kind == TypePredicateKind::AssertsIdentifier;
    let Some(argument) = usize::try_from(predicate.parameter_index.get())
        .ok()
        .and_then(|index| arguments[..known].get(index))
        .copied()
        .map(unparen)
    else {
        return;
    };
    let Some(guarded) = predicate.type_() else {
        if asserts {
            check_condition(argument, context);
        }
        return;
    };
    if !asserts && kind != TypePredicateKind::Identifier {
        return;
    }
    let checker = &mut *context.checker;
    let ty = constrained_type(checker, argument);
    if ty.flags().intersects(TypeFlags::AnyOrUnknown)
        || !checker.is_type_assignable_to_exported(ty, guarded)
        || !(checker.is_type_assignable_to_exported(guarded, ty)
            || guarded.flags().intersects(TypeFlags::Union))
    {
        return;
    }
    let function = if asserts {
        "assertion function"
    } else {
        "type guard"
    };
    let message = format!(
        "Unnecessary conditional, expression already has the type being checked by the {function}."
    );
    report(argument, ("typeGuardAlreadyIsType", &message), context);
}

fn is_array_method_with_predicate(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    let callee = estree::inner(node);
    if !is_member(callee)
        || !matches!(
            estree::static_member_name(callee, context).as_deref(),
            Some("every" | "filter" | "find" | "findIndex" | "findLast" | "findLastIndex" | "some")
        )
    {
        return false;
    }
    let object = constrained_type(context.checker, estree::inner(callee));
    union_parts(&object)
        .iter()
        .flat_map(intersection_parts)
        .any(|&part| context.checker.is_array_type_exported(part) || is_tuple_type_exported(part))
}

fn check_callback(callback: P<Node>, context: &mut RuleContext<'_>) {
    if matches!(
        callback.kind(),
        Kind::ArrowFunction | Kind::FunctionExpression
    ) && let Some(body) = callback.body()
    {
        if body.kind() != Kind::Block {
            return check_condition(body, context);
        }
        if let [statement] = body.as_block().statements().nodes()
            && statement.kind() == Kind::ReturnStatement
            && let Some(value) = statement.as_return_statement().expression()
        {
            return check_condition(value, context);
        }
    }
    let checker = &mut *context.checker;
    let ty = constrained_type(checker, callback);
    let signatures = all_call_signatures(checker, ty);
    if signatures.is_empty() {
        return;
    }
    let (mut falsy, mut truthy) = (false, false);
    for signature in signatures {
        let mut ty = checker.get_return_type_of_signature_exported(signature);
        if ty.flags().intersects(TypeFlags::TypeParameter) {
            match checker.get_base_constraint_of_type_exported(ty) {
                Some(constraint) => ty = constraint,
                None => return,
            }
        }
        if type_has_flag(ty, TypeFlags::AnyOrUnknown) {
            return;
        }
        falsy |= is_possibly_falsy(ty);
        truthy |= is_possibly_truthy(ty);
        if falsy && truthy {
            return;
        }
    }
    let message = if falsy {
        (
            "alwaysFalsyFunc",
            "This callback should return a conditional, but return is always falsy.",
        )
    } else {
        (
            "alwaysTruthyFunc",
            "This callback should return a conditional, but return is always truthy.",
        )
    };
    report(callback, message, context);
}

fn check_optional(node: P<Node>, context: &mut RuleContext<'_>) {
    let Some(question_dot) = estree::question_dot(node) else {
        return;
    };
    if !unchecked_indexed_access(context) && has_optional_array_index(node, context) {
        return;
    }
    if can_be_nullish(estree::inner(node), context) {
        return;
    }
    let (pos, end) = context.node_range(question_dot);
    let text = if node.kind() == Kind::PropertyAccessExpression {
        "."
    } else {
        ""
    };
    let node_type = if node.kind() == Kind::CallExpression {
        "CallExpression"
    } else {
        "MemberExpression"
    };
    context
        .report_with_id(
            (pos, end),
            "Unnecessary optional chain on a non-nullish value.",
            "neverOptionalChain",
            node_type,
        )
        .suggestions = vec![Suggestion {
        desc: "Remove unnecessary optional chain".to_owned(),
        fix: Fix {
            pos,
            end,
            text: text.to_owned(),
        },
        message_id: Some("suggestRemoveOptionalChain".to_owned()),
        data: None,
    }];
}

fn can_be_nullish(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    let ty = constrained_type(context.checker, node);
    if is_undecided(ty) {
        return true;
    }
    let from_origin = if is_member(node) {
        is_nullable_only_from_object(node, context)
    } else {
        is_call(node) && is_nullable_only_from_callee(node, context.checker)
    };
    !from_origin && is_nullable(ty)
}

/// Whether `object.property` is nullable only because `object` is.
fn is_nullable_only_from_object(node: P<Node>, context: &mut RuleContext<'_>) -> bool {
    let unchecked = unchecked_indexed_access(context);
    let checker = &mut *context.checker;
    let object = constrained_type(checker, estree::inner(node));
    let key = computed_property(node);
    let name = key.unwrap_or_else(|| node.as_property_access_expression().name());
    if !object.flags().intersects(TypeFlags::Union) || name.kind() != Kind::Identifier {
        return false;
    }
    let own = object.types().iter().any(|&part| {
        if let Some(key) = key {
            let key = constrained_type(checker, key);
            return is_nullable_property(checker, part, key);
        }
        if let Some(ty) = checker.get_type_of_property_of_type_exported(part, name.text()) {
            return is_nullable(ty);
        }
        checker
            .get_index_infos_of_type_exported(part)
            .iter()
            .any(|info| {
                info.key_type
                    .get()
                    .is_some_and(|key| type_name(checker, key) == "string")
                    && (unchecked || info.value_type.get().is_some_and(is_nullable))
            })
    });
    !own && is_nullable(object)
}

/// Whether `callee()` is nullable only because `callee` is.
fn is_nullable_only_from_callee(node: P<Node>, checker: &mut Checker) -> bool {
    let callee = constrained_type(checker, estree::inner(node));
    if !callee.flags().intersects(TypeFlags::Union) {
        return false;
    }
    let own = callee.types().iter().any(|&part| {
        call_signatures(checker, part)
            .iter()
            .any(|&signature| is_nullable(checker.get_return_type_of_signature_exported(signature)))
    });
    !own && is_nullable(callee)
}

#[derive(Clone, Copy)]
enum Comparison {
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
    Equal,
    NotEqual,
    StrictEqual,
    StrictNotEqual,
}

impl Comparison {
    fn of(operator: Kind) -> Option<Self> {
        Some(match operator {
            Kind::LessThanToken => Self::Less,
            Kind::LessThanEqualsToken => Self::LessOrEqual,
            Kind::GreaterThanToken => Self::Greater,
            Kind::GreaterThanEqualsToken => Self::GreaterOrEqual,
            Kind::EqualsEqualsToken => Self::Equal,
            Kind::ExclamationEqualsToken => Self::NotEqual,
            Kind::EqualsEqualsEqualsToken => Self::StrictEqual,
            Kind::ExclamationEqualsEqualsToken => Self::StrictNotEqual,
            _ => return None,
        })
    }

    fn text(self) -> &'static str {
        match self {
            Self::Less => "<",
            Self::LessOrEqual => "<=",
            Self::Greater => ">",
            Self::GreaterOrEqual => ">=",
            Self::Equal => "==",
            Self::NotEqual => "!=",
            Self::StrictEqual => "===",
            Self::StrictNotEqual => "!==",
        }
    }

    fn evaluate(self, left: &Static, right: &Static) -> bool {
        use std::cmp::Ordering::{Equal, Greater, Less};
        match self {
            Self::StrictEqual => left.strictly_equals(right),
            Self::StrictNotEqual => !left.strictly_equals(right),
            Self::Equal => left.loosely_equals(right),
            Self::NotEqual => !left.loosely_equals(right),
            Self::Less => left.compare(right) == Some(Less),
            Self::Greater => left.compare(right) == Some(Greater),
            Self::LessOrEqual => matches!(left.compare(right), Some(Less | Equal)),
            Self::GreaterOrEqual => matches!(left.compare(right), Some(Greater | Equal)),
        }
    }
}

/// The JavaScript value a type stands for, compared as JavaScript would.
enum Static {
    Undefined,
    Null,
    Boolean(bool),
    Number(f64),
    BigInt(bool, &'static str),
    String(&'static str),
}

impl Static {
    fn of(ty: P<Type>) -> Option<Self> {
        if let Some(value) = boolean_literal(ty) {
            return Some(Self::Boolean(value));
        }
        if ty.flags() == TypeFlags::Undefined {
            return Some(Self::Undefined);
        }
        if ty.flags() == TypeFlags::Null {
            return Some(Self::Null);
        }
        Some(match literal_value(ty)? {
            LiteralValue::String(text) => Self::String(text),
            LiteralValue::Number(number) => Self::Number(number.0),
            LiteralValue::Boolean(value) => Self::Boolean(value),
            LiteralValue::BigInt(number) => Self::BigInt(number.negative, number.base10_value),
        })
    }

    fn strictly_equals(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Undefined, Self::Undefined) | (Self::Null, Self::Null) => true,
            (Self::Boolean(a), Self::Boolean(b)) => a == b,
            (Self::Number(a), Self::Number(b)) => a == b,
            (Self::BigInt(a, x), Self::BigInt(b, y)) => a == b && x == y,
            (Self::String(a), Self::String(b)) => a == b,
            _ => false,
        }
    }

    fn is_nullish(&self) -> bool {
        matches!(self, Self::Undefined | Self::Null)
    }

    fn loosely_equals(&self, other: &Self) -> bool {
        if self.is_nullish() || other.is_nullish() {
            return self.is_nullish() && other.is_nullish();
        }
        match (self, other) {
            (Self::String(a), Self::String(b)) => a == b,
            _ => self.compare(other) == Some(std::cmp::Ordering::Equal),
        }
    }

    /// The order `<` and `>` see; none when either side is NaN.
    fn compare(&self, other: &Self) -> Option<std::cmp::Ordering> {
        match (self, other) {
            // JavaScript orders strings by UTF-16 code unit.
            (Self::String(a), Self::String(b)) => Some(a.encode_utf16().cmp(b.encode_utf16())),
            (Self::BigInt(a, x), Self::BigInt(b, y)) => {
                let size = (x.len(), x).cmp(&(y.len(), y));
                Some(match (a, b) {
                    (false, false) => size,
                    (true, true) => size.reverse(),
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                })
            }
            _ => self.number().partial_cmp(&other.number()),
        }
    }

    fn number(&self) -> f64 {
        match self {
            Self::Undefined => f64::NAN,
            Self::Null => 0.0,
            Self::Boolean(value) => f64::from(u8::from(*value)),
            Self::Number(number) => *number,
            Self::BigInt(negative, digits) => {
                let size: f64 = digits.parse().unwrap_or(0.0);
                if *negative { -size } else { size }
            }
            Self::String(text) => jsnum::from_string(text).0,
        }
    }
}
