//! `#[derive(lean_json::Deserialize)]`: see `lean-json`.
//!
//! It reads the `#[serde(...)]` attributes serde's own derive would, and refuses at compile time
//! the ones it does not honour, so that a type never reads differently without anyone noticing.
use proc_macro::TokenStream;
use proc_macro2::{Span, TokenStream as Tokens};
use quote::{format_ident, quote};
use syn::{Data, DeriveInput, Fields, Ident, LitStr, Type, spanned::Spanned};

#[proc_macro_derive(Deserialize, attributes(serde))]
pub fn derive(input: TokenStream) -> TokenStream {
    let input = syn::parse_macro_input!(input as DeriveInput);
    expand(&input)
        .unwrap_or_else(|error| error.to_compile_error())
        .into()
}

/// What a container says of itself.
struct Container {
    /// `serde`'s path, as `#[serde(crate = "...")]` gives it.
    serde: Tokens,
    deny_unknown: bool,
}

fn container(input: &DeriveInput) -> syn::Result<Container> {
    let mut out = Container {
        serde: quote!(::lean_json::serde),
        deny_unknown: false,
    };
    for attribute in input.attrs.iter().filter(|a| a.path().is_ident("serde")) {
        attribute.parse_nested_meta(|meta| {
            if meta.path.is_ident("crate") {
                let path: LitStr = meta.value()?.parse()?;
                out.serde = path.parse()?;
                Ok(())
            } else if meta.path.is_ident("deny_unknown_fields") {
                out.deny_unknown = true;
                Ok(())
            } else {
                Err(meta.error("lean_json::Deserialize does not honour this: derive serde's Deserialize for this type"))
            }
        })?;
    }
    Ok(out)
}

/// What a field says of itself: its name in JSON, and whether it may be absent.
struct Named {
    ident: Ident,
    json: String,
    ty: Type,
    optional: bool,
}

fn named(fields: &syn::FieldsNamed) -> syn::Result<Vec<Named>> {
    fields
        .named
        .iter()
        .map(|field| {
            let ident = field.ident.clone().expect("a named field");
            let mut json = ident.to_string();
            if let Some(raw) = json.strip_prefix("r#") {
                json = raw.to_owned();
            }
            // As serde: an `Option` that is absent is `None`.
            let mut optional = is_option(&field.ty);
            for attribute in field.attrs.iter().filter(|a| a.path().is_ident("serde")) {
                attribute.parse_nested_meta(|meta| {
                    if meta.path.is_ident("default") && !meta.input.peek(syn::Token![=]) {
                        optional = true;
                        Ok(())
                    } else if meta.path.is_ident("rename") {
                        let name: LitStr = meta.value()?.parse()?;
                        json = name.value();
                        Ok(())
                    } else if meta.path.is_ident("skip_serializing_if") {
                        // How the field is written, not how it is read.
                        let _: LitStr = meta.value()?.parse()?;
                        Ok(())
                    } else {
                        Err(meta.error("lean_json::Deserialize does not honour this: derive serde's Deserialize for this type"))
                    }
                })?;
            }
            Ok(Named {
                ident,
                json,
                ty: field.ty.clone(),
                optional,
            })
        })
        .collect()
}

fn is_option(ty: &Type) -> bool {
    match ty {
        Type::Path(path) if path.qself.is_none() => path
            .path
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "Option"),
        Type::Group(group) => is_option(&group.elem),
        Type::Paren(paren) => is_option(&paren.elem),
        _ => false,
    }
}

fn no_attributes(attrs: &[syn::Attribute], span: Span) -> syn::Result<()> {
    if attrs.iter().any(|a| a.path().is_ident("serde")) {
        return Err(syn::Error::new(
            span,
            "lean_json::Deserialize does not honour serde attributes here: derive serde's Deserialize for this type",
        ));
    }
    Ok(())
}

/// The body of `visit_map` for named fields: `build` is the value's path (`Name`, `Name::Variant`).
fn map_body(fields: &[Named], build: &Tokens, deny_unknown: bool, serde: &Tokens) -> Tokens {
    let names: Vec<&String> = fields.iter().map(|field| &field.json).collect();
    let slots: Vec<Ident> = (0..fields.len()).map(|i| format_ident!("__f{i}")).collect();
    let types = fields.iter().map(|field| &field.ty);
    let arms = fields
        .iter()
        .zip(&slots)
        .enumerate()
        .map(|(index, (field, slot))| {
            let name = &field.json;
            quote!(#index => ::lean_json::put(&mut #slot, &mut __map, #name)?,)
        });
    let unknown = if deny_unknown {
        quote!(_ => return ::core::result::Result::Err(#serde::de::Error::custom("unknown field")),)
    } else {
        quote!(_ => ::lean_json::skip(&mut __map)?,)
    };
    let values = fields.iter().zip(&slots).map(|(field, slot)| {
        let ident = &field.ident;
        let name = &field.json;
        if field.optional {
            quote!(#ident: #slot.unwrap_or_default(),)
        } else {
            quote!(#ident: ::lean_json::need(#slot, #name)?,)
        }
    });
    quote! {
        #(let mut #slots: ::core::option::Option<#types> = ::core::option::Option::None;)*
        while let ::core::option::Option::Some(__at) =
            #serde::de::MapAccess::next_key_seed(&mut __map, ::lean_json::Field(&[#(#names),*]))?
        {
            match __at {
                #(#arms)*
                #unknown
            }
        }
        ::core::result::Result::Ok(#build { #(#values)* })
    }
}

/// A visitor `name` whose value is `value` and that reads a map with `body`.
fn map_visitor(
    name: &Ident,
    value: &Ident,
    expecting: &str,
    body: &Tokens,
    serde: &Tokens,
) -> Tokens {
    quote! {
        struct #name;
        impl<'de> #serde::de::Visitor<'de> for #name {
            type Value = #value;
            fn expecting(&self, __f: &mut ::core::fmt::Formatter) -> ::core::fmt::Result {
                __f.write_str(#expecting)
            }
            fn visit_map<__A: #serde::de::MapAccess<'de>>(
                self,
                mut __map: __A,
            ) -> ::core::result::Result<#value, __A::Error> {
                #body
            }
        }
    }
}

fn expand(input: &DeriveInput) -> syn::Result<Tokens> {
    if !input.generics.params.is_empty() {
        return Err(syn::Error::new(
            input.generics.span(),
            "lean_json::Deserialize is for types without parameters",
        ));
    }
    let Container {
        serde,
        deny_unknown,
    } = container(input)?;
    let name = &input.ident;
    let name_text = name.to_string();
    let body = match &input.data {
        Data::Struct(data) => match &data.fields {
            Fields::Named(fields) => {
                let fields = named(fields)?;
                let body = map_body(&fields, &quote!(#name), deny_unknown, &serde);
                let visitor = map_visitor(
                    &format_ident!("__Visitor"),
                    name,
                    &format!("struct {name_text}"),
                    &body,
                    &serde,
                );
                quote! {
                    #visitor
                    #serde::Deserializer::deserialize_map(__deserializer, __Visitor)
                }
            }
            // A struct of one unnamed field reads as that field.
            Fields::Unnamed(fields) if fields.unnamed.len() == 1 => {
                no_attributes(&fields.unnamed[0].attrs, fields.span())?;
                quote! {
                    #serde::Deserialize::deserialize(__deserializer).map(#name)
                }
            }
            _ => {
                return Err(syn::Error::new(
                    input.span(),
                    "lean_json::Deserialize reads structs with named fields, or with one unnamed field",
                ));
            }
        },
        Data::Enum(data) => {
            if deny_unknown {
                return Err(syn::Error::new(
                    input.span(),
                    "deny_unknown_fields is for structs",
                ));
            }
            let mut names = Vec::new();
            let mut visitors = Vec::new();
            let mut arms = Vec::new();
            for (index, variant) in data.variants.iter().enumerate() {
                no_attributes(&variant.attrs, variant.span())?;
                let ident = &variant.ident;
                names.push(ident.to_string());
                match &variant.fields {
                    Fields::Unit => arms.push(quote! {
                        #index => {
                            #serde::de::VariantAccess::unit_variant(__variant)?;
                            ::core::result::Result::Ok(#name::#ident)
                        }
                    }),
                    Fields::Unnamed(fields) if fields.unnamed.len() == 1 => {
                        no_attributes(&fields.unnamed[0].attrs, fields.span())?;
                        arms.push(quote! {
                            #index => #serde::de::VariantAccess::newtype_variant(__variant).map(#name::#ident),
                        });
                    }
                    Fields::Named(fields) => {
                        let fields = named(fields)?;
                        let visitor = format_ident!("__Variant{index}");
                        let body = map_body(&fields, &quote!(#name::#ident), false, &serde);
                        visitors.push(map_visitor(
                            &visitor,
                            name,
                            &format!("struct variant {name_text}::{ident}"),
                            &body,
                            &serde,
                        ));
                        arms.push(quote! {
                            #index => #serde::de::VariantAccess::struct_variant(__variant, &[], #visitor),
                        });
                    }
                    Fields::Unnamed(_) => {
                        return Err(syn::Error::new(
                            variant.span(),
                            "lean_json::Deserialize reads variants with named fields, one unnamed field, or none",
                        ));
                    }
                }
            }
            let expecting = format!("enum {name_text}");
            quote! {
                #(#visitors)*
                struct __Visitor;
                impl<'de> #serde::de::Visitor<'de> for __Visitor {
                    type Value = #name;
                    fn expecting(&self, __f: &mut ::core::fmt::Formatter) -> ::core::fmt::Result {
                        __f.write_str(#expecting)
                    }
                    fn visit_enum<__A: #serde::de::EnumAccess<'de>>(
                        self,
                        __data: __A,
                    ) -> ::core::result::Result<#name, __A::Error> {
                        let (__at, __variant) = #serde::de::EnumAccess::variant_seed(
                            __data,
                            ::lean_json::Variant(&[#(#names),*]),
                        )?;
                        match __at {
                            #(#arms)*
                            // `Variant` answers a place among the variants or an error.
                            _ => ::core::result::Result::Err(#serde::de::Error::custom("unknown variant")),
                        }
                    }
                }
                #serde::Deserializer::deserialize_enum(__deserializer, #name_text, &[#(#names),*], __Visitor)
            }
        }
        Data::Union(_) => {
            return Err(syn::Error::new(
                input.span(),
                "lean_json::Deserialize does not read unions",
            ));
        }
    };
    Ok(quote! {
        #[automatically_derived]
        impl<'de> #serde::Deserialize<'de> for #name {
            fn deserialize<__D: #serde::Deserializer<'de>>(
                __deserializer: __D,
            ) -> ::core::result::Result<Self, __D::Error> {
                #body
            }
        }
    })
}
