; Adapted from Aider's tree-sitter language queries.
; Source: https://github.com/Aider-AI/aider/blob/main/aider/queries/tree-sitter-languages/cpp-tags.scm
; License: MIT (Apache-2.0 dual) — see https://github.com/Aider-AI/aider/blob/main/LICENSE
; Definitions and references only: the repo map renders signature lines, so the
; leading-comment captures Aider uses for documentation are omitted here.
;
; The C++ grammar is a superset of C, so .h files are parsed with it and the C
; shapes (structs, unions, enums, typedefs, prototypes) are captured here too.

; Class, struct and union definitions share a field_declaration_list body.
; Capture the terminal type_identifier for bare, specialized and qualified
; names (up to three scopes) so it matches type references.
(_
  name: [
    (type_identifier) @name.definition.class
    (template_type name: (type_identifier) @name.definition.class)
    (qualified_identifier
      name: [
        (type_identifier) @name.definition.class
        (template_type name: (type_identifier) @name.definition.class)
        (qualified_identifier
          name: [
            (type_identifier) @name.definition.class
            (template_type name: (type_identifier) @name.definition.class)
            (qualified_identifier
              name: [
                (type_identifier) @name.definition.class
                (template_type name: (type_identifier) @name.definition.class)
              ])
          ])
      ])
  ]
  body: (field_declaration_list)) @definition.class

; Enums use an enumerator_list body and their own definition kind.
(enum_specifier
  name: [
    (type_identifier) @name.definition.enum
    (qualified_identifier
      name: [
        (type_identifier) @name.definition.enum
        (qualified_identifier
          name: [
            (type_identifier) @name.definition.enum
            (qualified_identifier name: (type_identifier) @name.definition.enum)
          ])
      ])
  ]
  body: (enumerator_list)) @definition.enum

(namespace_definition
  name: [(namespace_identifier) (nested_namespace_specifier)] @name.definition.module) @definition.module

; using X = Y; aliases, plus the C typedef shapes.
(alias_declaration
  name: (type_identifier) @name.definition.type) @definition.type

(type_definition
  declarator: [
    (type_identifier) @name.definition.type
    (pointer_declarator
      declarator: (type_identifier) @name.definition.type)
    (array_declarator
      declarator: (type_identifier) @name.definition.type)
  ]) @definition.type

; One pattern for every function shape: free functions and prototypes
; (identifier), in-class declarations (field_identifier), and out-of-class
; definitions, constructors, destructors and operators, which wrap the name in
; a qualified_identifier. Nested qualification (app::Store::count) puts another
; qualified_identifier in the name field, so the alternatives below cover up to
; three scopes. Explicit template arguments wrap the terminal identifier in
; template_function. Matching the declarator keeps pointer- and
; reference-returning signatures in scope, where it sits under a
; pointer_declarator or reference_declarator.
(function_declarator
  declarator: [
    (identifier) @name.definition.function
    (template_function name: (identifier) @name.definition.function)
    (field_identifier) @name.definition.method
    (destructor_name) @name.definition.method
    (operator_name) @name.definition.function
    (qualified_identifier
      name: [
        (identifier) @name.definition.method
        (template_function name: (identifier) @name.definition.method)
        (destructor_name) @name.definition.method
        (operator_name) @name.definition.method
        (qualified_identifier
          name: [
            (identifier) @name.definition.method
            (template_function name: (identifier) @name.definition.method)
            (destructor_name) @name.definition.method
            (operator_name) @name.definition.method
            (qualified_identifier
              name: [
                (identifier) @name.definition.method
                (template_function name: (identifier) @name.definition.method)
                (destructor_name) @name.definition.method
                (operator_name) @name.definition.method
              ])
          ])
      ])
  ]) @definition.function

; Conversion operators use a separate declarator, even when qualified.
(operator_cast) @name.definition.method @definition.function

; Calls name their callee in the function field. Direct calls use identifier,
; member calls wrap the field in field_expression, and explicit template
; arguments wrap the name in template_function or template_method. Qualified
; calls use a qualified_identifier, which nests for names such as
; app::Store::count.
(call_expression
  function: [
    (identifier) @name.reference.call
    (template_function
      name: (identifier) @name.reference.call)
    (field_expression
      field: (field_identifier) @name.reference.call)
    (field_expression
      field: (template_method
        name: (field_identifier) @name.reference.call))
    (qualified_identifier
      name: [
        (identifier) @name.reference.call
        (template_function
          name: (identifier) @name.reference.call)
        (qualified_identifier
          name: [
            (identifier) @name.reference.call
            (template_function
              name: (identifier) @name.reference.call)
            (qualified_identifier
              name: [
                (identifier) @name.reference.call
                (template_function
                  name: (identifier) @name.reference.call)
              ])
          ])
      ])
  ]) @reference.call

; Class, struct, enum, typedef and template-argument types are type_identifier
; nodes. Self-references are dropped when the graph is built.
(type_identifier) @name.reference.type
