use anyhow::{anyhow, bail};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use super::ast::{self, Kind, Node};
use super::tokens::{self, TokenKind};
use crate::directives::{Comment, CommentKind};
use crate::text::LineIndex;

pub fn comments(text: &str) -> anyhow::Result<Vec<Comment>> {
    let index = LineIndex::new(text);
    let tokens = tokens::tokenize(&index).map_err(|_| anyhow!("Invalid GraphQL token stream"))?;
    Ok(tokens
        .into_iter()
        .filter(|token| token.kind == TokenKind::Comment)
        .map(|token| {
            let value = token.value.unwrap_or_default();
            Comment {
                kind: if value.trim_start().starts_with("eslint") {
                    CommentKind::Block
                } else {
                    CommentKind::Line
                },
                value,
                start: token.start,
                end: token.end,
            }
        })
        .collect())
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Default, Serialize)]
struct WireFields<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    variable: Option<usize>,
    #[serde(rename = "selectionSet", skip_serializing_if = "Option::is_none")]
    selection_set: Option<usize>,
    #[serde(rename = "typeCondition", skip_serializing_if = "Option::is_none")]
    type_condition: Option<usize>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    ty: Option<usize>,
    #[serde(rename = "defaultValue", skip_serializing_if = "Option::is_none")]
    default_value: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<usize>,
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    arguments: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    directives: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    interfaces: &'a [usize],
    #[serde(
        rename = "variableDefinitions",
        skip_serializing_if = "<[usize]>::is_empty"
    )]
    variable_definitions: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    definitions: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    selections: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    values: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    types: &'a [usize],
    #[serde(rename = "operationTypes", skip_serializing_if = "<[usize]>::is_empty")]
    operation_types: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    locations: &'a [usize],
    #[serde(skip_serializing_if = "<[usize]>::is_empty")]
    fields: &'a [usize],
}

impl<'a> WireFields<'a> {
    fn from_node(node: &'a Node) -> Self {
        let (type_condition, ty) =
            if matches!(node.kind, Kind::FragmentDefinition | Kind::InlineFragment) {
                (node.ty, None)
            } else {
                (None, node.ty)
            };
        let (default_value, value) = if matches!(
            node.kind,
            Kind::VariableDefinition | Kind::InputValueDefinition
        ) {
            (node.value, None)
        } else {
            (None, node.value)
        };
        let mut out = Self {
            name: node.name,
            alias: node.alias,
            description: node.description,
            variable: node.variable,
            selection_set: node.selection_set,
            type_condition,
            ty,
            default_value,
            value,
            arguments: &node.arguments,
            directives: &node.directives,
            interfaces: &node.interfaces,
            variable_definitions: &node.variable_definitions,
            ..Self::default()
        };
        match node.kind {
            Kind::Document => out.definitions = &node.items,
            Kind::SelectionSet => out.selections = &node.items,
            Kind::ListValue | Kind::EnumTypeDefinition | Kind::EnumTypeExtension => {
                out.values = &node.items;
            }
            Kind::UnionTypeDefinition | Kind::UnionTypeExtension => out.types = &node.items,
            Kind::SchemaDefinition | Kind::SchemaExtension => out.operation_types = &node.items,
            Kind::DirectiveDefinition => out.locations = &node.items,
            Kind::ObjectValue
            | Kind::ObjectTypeDefinition
            | Kind::ObjectTypeExtension
            | Kind::InterfaceTypeDefinition
            | Kind::InterfaceTypeExtension
            | Kind::InputObjectTypeDefinition
            | Kind::InputObjectTypeExtension => out.fields = &node.items,
            _ => {}
        }
        out
    }

    fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.alias.is_none()
            && self.description.is_none()
            && self.variable.is_none()
            && self.selection_set.is_none()
            && self.type_condition.is_none()
            && self.ty.is_none()
            && self.default_value.is_none()
            && self.value.is_none()
            && self.arguments.is_empty()
            && self.directives.is_empty()
            && self.interfaces.is_empty()
            && self.variable_definitions.is_empty()
            && self.definitions.is_empty()
            && self.selections.is_empty()
            && self.values.is_empty()
            && self.types.is_empty()
            && self.operation_types.is_empty()
            && self.locations.is_empty()
            && self.fields.is_empty()
    }
}

#[derive(Serialize)]
struct WireNode<'a> {
    kind: &'static str,
    #[serde(rename = "startToken", skip_serializing_if = "Option::is_none")]
    start_token: Option<usize>,
    #[serde(rename = "endToken", skip_serializing_if = "Option::is_none")]
    end_token: Option<usize>,
    #[serde(skip_serializing_if = "WireFields::is_empty")]
    fields: WireFields<'a>,
    #[serde(skip_serializing_if = "str::is_empty")]
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<&'static str>,
    #[serde(skip_serializing_if = "is_false")]
    block: bool,
    #[serde(skip_serializing_if = "is_false")]
    repeatable: bool,
}

#[derive(Serialize)]
struct WireToken<'a> {
    kind: &'a str,
    start: usize,
    end: usize,
    line: u32,
    column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a str>,
}

#[derive(Serialize)]
struct WireDocument<'a> {
    nodes: Vec<WireNode<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<Vec<WireToken<'a>>>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ParseInput {
    Text(String),
    WithOptions {
        text: String,
        #[serde(default = "default_true")]
        tokens: bool,
    },
}

impl ParseInput {
    fn parts(&self) -> (&str, bool) {
        match self {
            Self::Text(text) => (text.as_str(), true),
            Self::WithOptions { text, tokens } => (text.as_str(), *tokens),
        }
    }
}

type SchemaWaitSlot = Arc<(Mutex<Option<Result<Arc<String>, String>>>, Condvar)>;

enum SchemaCacheEntry {
    InFlight(SchemaWaitSlot),
    Ready(Arc<String>),
}

const MIN_CACHED_SCHEMA_BYTES: usize = 16 * 1024;
const MAX_CACHED_SCHEMAS: usize = 8;

static SCHEMA_WIRE_CACHE: OnceLock<Mutex<HashMap<String, SchemaCacheEntry>>> = OnceLock::new();

/// Serialize Apollo syntax without recursively nesting large GraphQL documents.
pub fn parse_wire_json(text: &str) -> anyhow::Result<String> {
    parse_wire_json_with_options(text, true)
}

fn parse_unlocated_cached(text: &str) -> anyhow::Result<Arc<String>> {
    let cache = SCHEMA_WIRE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let existing_waiter = {
        let mut guard = cache.lock().expect("GraphQL schema cache poisoned");
        match guard.get(text) {
            Some(SchemaCacheEntry::Ready(value)) => return Ok(Arc::clone(value)),
            Some(SchemaCacheEntry::InFlight(slot)) => Some(Arc::clone(slot)),
            None => {
                if guard.len() >= MAX_CACHED_SCHEMAS {
                    guard.retain(|_, entry| matches!(entry, SchemaCacheEntry::InFlight(_)));
                }
                let slot: SchemaWaitSlot = Arc::new((Mutex::new(None), Condvar::new()));
                guard.insert(text.to_owned(), SchemaCacheEntry::InFlight(slot));
                None
            }
        }
    };
    if let Some(slot) = existing_waiter {
        let (lock, signal) = &*slot;
        let mut outcome = lock.lock().expect("GraphQL schema waiter poisoned");
        loop {
            if let Some(result) = outcome.as_ref() {
                return result.clone().map_err(|message| anyhow!("{message}"));
            }
            outcome = signal
                .wait(outcome)
                .expect("GraphQL schema waiter poisoned");
        }
    }
    // A panic must still resolve the in-flight entry, or every other thread
    // that asked for this schema waits forever.
    let computed = std::panic::catch_unwind(|| parse_wire_json_uncached(text, false))
        .unwrap_or_else(|_| Err(anyhow!("GraphQL schema parser panicked")))
        .map(Arc::new);
    let stored_outcome = match &computed {
        Ok(value) => Ok(Arc::clone(value)),
        Err(error) => Err(error.to_string()),
    };
    let slot = {
        let mut guard = cache.lock().expect("GraphQL schema cache poisoned");
        match &stored_outcome {
            Ok(value) => guard.insert(text.to_owned(), SchemaCacheEntry::Ready(Arc::clone(value))),
            Err(_) => guard.remove(text),
        }
    };
    if let Some(SchemaCacheEntry::InFlight(slot)) = slot
        && let Ok(mut outcome) = slot.0.lock()
    {
        *outcome = Some(stored_outcome);
        slot.1.notify_all();
    }
    computed
}

fn parse_wire_json_with_options(text: &str, include_tokens: bool) -> anyhow::Result<String> {
    if !include_tokens && text.len() >= MIN_CACHED_SCHEMA_BYTES {
        return parse_unlocated_cached(text).map(|cached| (*cached).clone());
    }
    parse_wire_json_uncached(text, include_tokens)
}

fn parse_wire_json_uncached(text: &str, include_tokens: bool) -> anyhow::Result<String> {
    let tree = apollo_parser::Parser::new(text).parse();
    if let Some(error) = tree.errors().next() {
        bail!(
            "GraphQL parser: {} at byte {}",
            error.message(),
            error.index()
        );
    }
    if !include_tokens {
        let raw_nodes = ast::build_unlocated(&tree.document()).map_err(|error| anyhow!(error.0))?;
        let nodes: Vec<WireNode<'_>> = raw_nodes
            .iter()
            .map(|node| WireNode {
                kind: node.kind.as_str(),
                start_token: None,
                end_token: None,
                fields: WireFields::from_node(node),
                text: &node.text,
                operation: node.operation.map(|operation| operation.as_str()),
                block: node.block,
                repeatable: node.repeatable,
            })
            .collect();
        return Ok(serde_json::to_string(&WireDocument {
            nodes,
            tokens: None,
        })?);
    }
    let index = LineIndex::new(text);
    let tokens = tokens::tokenize(&index).map_err(|errors| {
        anyhow!(
            "GraphQL lexer: {} at byte {}",
            errors[0].message,
            errors[0].offset
        )
    })?;
    let doc = ast::build(&tree.document(), tokens).map_err(|error| anyhow!(error.0))?;
    let nodes: Vec<WireNode<'_>> = doc
        .nodes
        .iter()
        .map(|node| WireNode {
            kind: node.kind.as_str(),
            start_token: Some(node.start_token),
            end_token: Some(node.end_token),
            fields: WireFields::from_node(node),
            text: &node.text,
            operation: node.operation.map(|operation| operation.as_str()),
            block: node.block,
            repeatable: node.repeatable,
        })
        .collect();
    let strings: HashMap<_, _> = doc
        .nodes
        .iter()
        .filter(|node| node.kind == Kind::StringValue)
        .map(|node| (doc.tokens[node.start_token].start, node.text.as_str()))
        .collect();
    let tokens: Vec<WireToken<'_>> = doc
        .tokens
        .iter()
        .map(|token| {
            let kind = token.kind.description().trim_matches('"');
            let value = match token.kind {
                TokenKind::String | TokenKind::BlockString => strings.get(&token.start).copied(),
                _ => token.value.as_deref(),
            };
            WireToken {
                kind,
                start: token.utf16_start,
                end: token.utf16_end,
                line: token.line,
                column: token.column,
                value,
            }
        })
        .collect();
    Ok(serde_json::to_string(&WireDocument {
        nodes,
        tokens: Some(tokens),
    })?)
}

/// `--parse-graphql`: a JSON array of documents on stdin, their parse on stdout.
pub fn run() -> anyhow::Result<()> {
    let input = std::io::read_to_string(std::io::stdin().lock())?;
    print!("{}", parse_json(&input)?);
    Ok(())
}

/// The `--parse-graphql` transform as a function, for the in-process binding.
pub fn parse_json(input: &str) -> anyhow::Result<String> {
    let documents: Vec<ParseInput> = serde_json::from_str(input)?;
    if documents.len() == 1 {
        let (text, include_tokens) = documents[0].parts();
        if !include_tokens && text.len() >= MIN_CACHED_SCHEMA_BYTES {
            let cached = parse_unlocated_cached(text)?;
            let mut out = String::with_capacity(cached.len() + 2);
            out.push('[');
            out.push_str(&cached);
            out.push(']');
            return Ok(out);
        }
    }
    let parsed: Vec<String> = if documents.len() > 1 {
        documents
            .par_iter()
            .map(|item| {
                let (text, include_tokens) = item.parts();
                parse_wire_json_with_options(text, include_tokens)
            })
            .collect::<anyhow::Result<Vec<_>>>()?
    } else {
        documents
            .iter()
            .map(|item| {
                let (text, include_tokens) = item.parts();
                parse_wire_json_with_options(text, include_tokens)
            })
            .collect::<anyhow::Result<Vec<_>>>()?
    };
    let total_len: usize = parsed.iter().map(|s| s.len() + 1).sum::<usize>() + 2;
    let mut out = String::with_capacity(total_len);
    out.push('[');
    for (idx, doc) in parsed.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(doc);
    }
    out.push(']');
    Ok(out)
}
