//! The type helpers typescript-eslint and ts-api-utils share between rules.

use lintrs::native::{is_default_library_symbol, type_has_flag};
use lintrs::ts::ast::{Kind, Node, SymbolFlags};
use lintrs::ts::checker::{
    Checker, LiteralValue, ObjectFlags, Signature, SignatureKind, Type, TypeFlags,
};
use lintrs::ts::compiler::Program;
use lintrs::ts::core::P;

/// The members of a union, or the type itself.
pub fn union_parts(ty: &P<Type>) -> &[P<Type>] {
    if ty.flags().intersects(TypeFlags::Union) {
        ty.types()
    } else {
        std::slice::from_ref(ty)
    }
}

/// The members of an intersection, or the type itself.
pub fn intersection_parts(ty: &P<Type>) -> &[P<Type>] {
    if ty.flags().intersects(TypeFlags::Intersection) {
        ty.types()
    } else {
        std::slice::from_ref(ty)
    }
}

/// `getConstrainedTypeAtLocation`: a node's type, or the constraint of its
/// generic type when it has one.
pub fn constrained_type(checker: &mut Checker, node: P<Node>) -> P<Type> {
    let ty = checker.get_type_at_location(node);
    checker
        .get_base_constraint_of_type_exported(ty)
        .unwrap_or(ty)
}

pub fn call_signatures(checker: &mut Checker, ty: P<Type>) -> &'static [P<Signature>] {
    checker.get_signatures_of_type_exported(ty, SignatureKind::Call)
}

/// ts-api-utils' `getCallSignaturesOfType`, which looks into unions and
/// intersections.
pub fn all_call_signatures(checker: &mut Checker, ty: P<Type>) -> Vec<P<Signature>> {
    if ty.flags().intersects(TypeFlags::Union) {
        return ty
            .types()
            .iter()
            .flat_map(|&part| all_call_signatures(checker, part))
            .collect();
    }
    if ty.flags().intersects(TypeFlags::Intersection) {
        let mut found: Option<Vec<P<Signature>>> = None;
        for &part in ty.types() {
            let signatures = all_call_signatures(checker, part);
            if !signatures.is_empty() {
                if found.is_some() {
                    return Vec::new();
                }
                found = Some(signatures);
            }
        }
        return found.unwrap_or_default();
    }
    call_signatures(checker, ty).to_vec()
}

const LITERAL: TypeFlags = TypeFlags::StringLiteral
    .union(TypeFlags::NumberLiteral)
    .union(TypeFlags::BigIntLiteral);

pub fn literal_value(ty: P<Type>) -> Option<LiteralValue> {
    ty.flags()
        .intersects(LITERAL)
        .then(|| ty.as_literal_type().value())
        .flatten()
}

pub fn boolean_literal(ty: P<Type>) -> Option<bool> {
    if !ty.flags().intersects(TypeFlags::BooleanLiteral) {
        return None;
    }
    match ty.as_literal_type().value() {
        Some(LiteralValue::Boolean(value)) => Some(value),
        _ => None,
    }
}

fn is_falsy_value(value: Option<LiteralValue>) -> bool {
    match value {
        Some(LiteralValue::String(text)) => text.is_empty(),
        Some(LiteralValue::Number(number)) => number.0 == 0.0 || number.0.is_nan(),
        // tsrs keeps zero as no digits.
        Some(LiteralValue::BigInt(number)) => number.base10_value.is_empty(),
        Some(LiteralValue::Boolean(value)) => !value,
        None => true,
    }
}

fn is_falsy_type(ty: P<Type>) -> bool {
    if ty
        .flags()
        .intersects(TypeFlags::Undefined | TypeFlags::Null | TypeFlags::Void)
    {
        return true;
    }
    if ty.flags().intersects(LITERAL) {
        return is_falsy_value(literal_value(ty));
    }
    boolean_literal(ty) == Some(false)
}

fn is_truthy_literal(ty: P<Type>) -> bool {
    boolean_literal(ty) == Some(true)
        || (ty.flags().intersects(LITERAL) && !is_falsy_value(literal_value(ty)))
}

pub fn is_possibly_falsy(ty: P<Type>) -> bool {
    union_parts(&ty).iter().any(|part| {
        intersection_parts(part)
            .iter()
            .any(|&t| !is_truthy_literal(t) && t.flags().intersects(TypeFlags::PossiblyFalsy))
    })
}

pub fn is_possibly_truthy(ty: P<Type>) -> bool {
    union_parts(&ty)
        .iter()
        .any(|part| intersection_parts(part).iter().all(|&t| !is_falsy_type(t)))
}

/// `isNullableType`: accepts null or undefined.
pub fn is_nullable(ty: P<Type>) -> bool {
    type_has_flag(
        ty,
        TypeFlags::Any
            | TypeFlags::Unknown
            | TypeFlags::Null
            | TypeFlags::Undefined
            | TypeFlags::Void,
    )
}

/// `getTypeName`: `string` for anything string-like, else the printed type.
pub fn type_name(checker: &mut Checker, ty: P<Type>) -> String {
    if ty.flags().intersects(TypeFlags::StringLike) {
        return "string".to_owned();
    }
    if ty.flags().intersects(TypeFlags::TypeParameter)
        && let Some(symbol) = ty.symbol()
        && let Some(&declaration) = symbol.declarations().first()
        && declaration.kind() == Kind::TypeParameter
        && let Some(constraint) = declaration.as_type_parameter_declaration().constraint
    {
        let constraint = checker.get_type_from_type_node_exported(constraint);
        return type_name(checker, constraint);
    }
    if ty.flags().intersects(TypeFlags::Union)
        && ty
            .types()
            .iter()
            .all(|&part| type_name(checker, part) == "string")
    {
        return "string".to_owned();
    }
    if ty.flags().intersects(TypeFlags::Intersection)
        && ty
            .types()
            .iter()
            .any(|&part| type_name(checker, part) == "string")
    {
        return "string".to_owned();
    }
    checker.type_to_string_exported(ty)
}

/// `isThenableType`: has a `then` method that takes a callback.
fn is_thenable(checker: &mut Checker, node: P<Node>, ty: P<Type>) -> bool {
    let apparent = checker.get_apparent_type_exported(ty);
    for &part in union_parts(&apparent) {
        let Some(then) = checker.get_property_of_type_exported(part, "then") else {
            continue;
        };
        let Some(then_type) = checker.get_type_of_symbol_at_location(then, Some(node)) else {
            continue;
        };
        for &callable in union_parts(&then_type) {
            for &signature in call_signatures(checker, callable) {
                if let Some(&parameter) = signature.parameters().first()
                    && is_callback(checker, node, parameter)
                {
                    return true;
                }
            }
        }
    }
    false
}

fn is_callback(
    checker: &mut Checker,
    node: P<Node>,
    parameter: P<lintrs::ts::ast::Symbol>,
) -> bool {
    let Some(ty) = checker.get_type_of_symbol_at_location(parameter, Some(node)) else {
        return false;
    };
    let mut ty = checker.get_apparent_type_exported(ty);
    let rest = parameter.value_declaration().is_some_and(|declaration| {
        declaration.kind() == Kind::Parameter
            && declaration
                .as_parameter_declaration()
                .dot_dot_dot_token()
                .is_some()
    });
    if rest {
        match checker.get_number_index_type(ty) {
            Some(element) => ty = element,
            None => return false,
        }
    }
    union_parts(&ty)
        .iter()
        .any(|&part| !call_signatures(checker, part).is_empty())
}

/// `needsToBeAwaited(...) === Awaitable.Never`: neither a promise nor a type
/// that could turn out to be one.
pub fn is_never_awaitable(checker: &mut Checker, node: P<Node>, ty: P<Type>) -> bool {
    let ty = if ty.flags().intersects(TypeFlags::TypeParameter) {
        match checker.get_base_constraint_of_type_exported(ty) {
            Some(constraint) => constraint,
            None => return false,
        }
    } else {
        ty
    };
    !type_has_flag(ty, TypeFlags::AnyOrUnknown) && !is_thenable(checker, node, ty)
}

/// Whether the type has the property a well-known symbol such as
/// `Symbol.iterator` names.
pub fn has_well_known_symbol(checker: &mut Checker, ty: P<Type>, name: &str) -> bool {
    let known = checker.get_property_name_for_known_symbol_name(name);
    checker
        .get_properties_of_type_exported(ty)
        .iter()
        .any(|property| property.name() == known)
}

pub fn is_type_reference(ty: P<Type>) -> bool {
    ty.flags().intersects(TypeFlags::Object) && ty.object_flags().intersects(ObjectFlags::Reference)
}

/// `isBuiltinSymbolLike`: the type is, or extends, the default library's
/// `name`.
pub fn is_builtin_like(checker: &mut Checker, program: &Program, ty: P<Type>, name: &str) -> bool {
    if ty.flags().intersects(TypeFlags::Intersection) {
        return ty
            .types()
            .iter()
            .any(|&part| is_builtin_like(checker, program, part, name));
    }
    if ty.flags().intersects(TypeFlags::Union) {
        return ty
            .types()
            .iter()
            .all(|&part| is_builtin_like(checker, program, part, name));
    }
    if ty.flags().intersects(TypeFlags::TypeParameter) {
        return checker
            .get_base_constraint_of_type_exported(ty)
            .is_some_and(|constraint| is_builtin_like(checker, program, constraint, name));
    }
    let Some(symbol) = ty.symbol() else {
        return false;
    };
    if symbol.name() == name && is_default_library_symbol(program, symbol) {
        return true;
    }
    if !symbol
        .flags()
        .intersects(SymbolFlags::Class | SymbolFlags::Interface)
    {
        return false;
    }
    let declared = checker.get_declared_type_of_symbol_exported(symbol);
    checker
        .get_base_types_exported(declared)
        .iter()
        .any(|&base| is_builtin_like(checker, program, base, name))
}
