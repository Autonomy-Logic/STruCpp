// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
//
// KEEP THIS HEADER C++14-CLEAN: it is included by iec_string.hpp, which the C/C++ Function Block include chain
// compiles as gnu++14 (see the warning at the top of iec_string.hpp).
/**
 * @file iec_string_ref.hpp
 * @brief Length-erased references for STRING / WSTRING VAR_IN_OUT and VAR_OUTPUT parameters.
 *
 * A function or method parameter `VAR_IN_OUT s : STRING[n]` (or VAR_OUTPUT) is a `IECStringParam<n>`: a reference
 * to the caller's own variable, whatever its capacity. Its C++ type depends only on the read window
 * K = max(n, 254), so STRING, STRING[10] and STRING[20] parameters share one type and a method override keeps the
 * base method's signature.
 *
 * The reference holds the variable's address and the operations of its exact type (`IECStringRefOps`), so a
 * variable is only ever accessed as the type it was created with. Reads copy the value into a `IECString<K>`;
 * writes are truncated to the variable's own capacity.
 *
 * At a call site, `iec_string_arg<n>(variable)` binds the parameter: directly to the variable when its capacity is
 * at least n, otherwise to a copy of capacity n that is written back, truncated, when the helper is destroyed.
 */
#pragma once

#include <cstddef>
#include <cstring>
#include <type_traits>

namespace strucpp {

/** The operations on one string variable type, used through a length-erased reference. */
template <typename Char>
struct IECStringRefOps {
    std::size_t capacity;
    std::size_t (*length)(const void* var);
    std::size_t (*read)(const void* var, Char* dest, std::size_t max);
    void (*assign)(void* var, const Char* src, std::size_t len);
};

/** `IECStringRefOps` of a variable type with `length()`, `c_str()` and `set(value_type)` (IECStringVar, IECWStringVar). */
template <typename Char, typename Var>
struct IECStringRefVarOps {
    static std::size_t length(const void* var) noexcept { return static_cast<const Var*>(var)->length(); }

    static std::size_t read(const void* var, Char* dest, std::size_t max) noexcept {
        const Var* v = static_cast<const Var*>(var);
        std::size_t len = v->length();
        if (len > max) len = max;
        std::memcpy(dest, v->c_str(), len * sizeof(Char));
        return len;
    }

    static void assign(void* var, const Char* src, std::size_t len) noexcept {
        static_cast<Var*>(var)->set(typename Var::value_type(src, len));
    }
};

template <typename Char, typename Var>
constexpr IECStringRefOps<Char> iec_string_ref_ops = {
    Var::value_type::max_length, &IECStringRefVarOps<Char, Var>::length, &IECStringRefVarOps<Char, Var>::read,
    &IECStringRefVarOps<Char, Var>::assign};

/**
 * Reference to a `Var<M>` of any capacity M, read through a `Str<K>` window.
 *
 * Copying a reference rebinds (it refers to the same variable); assigning to one writes the value.
 */
template <typename Char, template <std::size_t> class Str, template <std::size_t> class Var, std::size_t K>
class IECBasicStringRef {
    template <typename C, template <std::size_t> class S, template <std::size_t> class V, std::size_t K2>
    friend class IECBasicStringRef;

public:
    using value_type = Str<K>;

    template <std::size_t M>
    IECBasicStringRef(Var<M>& var) noexcept : var_(&var), ops_(&iec_string_ref_ops<Char, Var<M>>) {}

    IECBasicStringRef(const IECBasicStringRef&) noexcept = default;

    template <std::size_t K2>
    IECBasicStringRef(const IECBasicStringRef<Char, Str, Var, K2>& other) noexcept
        : var_(other.var_), ops_(other.ops_) {}

    IECBasicStringRef& operator=(const IECBasicStringRef& other) noexcept { return *this = other.get(); }

    template <std::size_t K2>
    IECBasicStringRef& operator=(const IECBasicStringRef<Char, Str, Var, K2>& other) noexcept {
        return *this = other.get();
    }

    template <std::size_t N>
    IECBasicStringRef& operator=(const Str<N>& value) noexcept {
        ops_->assign(var_, value.c_str(), value.length());
        return *this;
    }

    template <std::size_t N>
    IECBasicStringRef& operator=(const Var<N>& var) noexcept {
        const Str<N> value = var.get();
        return *this = value;
    }

    IECBasicStringRef& operator=(const Char* str) noexcept { return *this = value_type(str); }

    /** The variable's value, truncated to the first K characters. */
    const value_type get() const noexcept {
        Char buf[K + 1];
        const std::size_t len = ops_->read(var_, buf, K);
        return value_type(buf, len);
    }

    void set(const value_type& value) noexcept { *this = value; }

    std::size_t length() const noexcept { return ops_->length(var_); }

    /** Capacity of the referenced variable. */
    std::size_t capacity() const noexcept { return ops_->capacity; }

    /** Address of the referenced variable (ADR). */
    void* address() const noexcept { return var_; }

private:
    void* var_;
    const IECStringRefOps<Char>* ops_;
};

/**
 * A STRING / WSTRING VAR_IN_OUT or VAR_OUTPUT argument for a parameter of declared length N, bound to `Target`
 * (a `Var<M>` or a reference). Converts to the parameter's reference: the target itself when its capacity is at
 * least N, else a copy of capacity N, written back (truncated) when this helper is destroyed. Also converts to
 * `Var<N>&` for callees whose parameter is a variable of that exact type (archives built before references).
 */
template <typename Char, template <std::size_t> class Str, template <std::size_t> class Var, std::size_t N,
          typename Target>
class IECBasicStringArg {
public:
    using Ref = IECBasicStringRef<Char, Str, Var, (N > 254 ? N : 254)>;

    explicit IECBasicStringArg(Target& target) noexcept : target_(&target), ref_(target), copy_(), copied_(false) {}

    IECBasicStringArg(IECBasicStringArg&& other) noexcept
        : target_(other.target_), ref_(other.ref_), copy_(), copied_(false) {}

    IECBasicStringArg(const IECBasicStringArg&) = delete;
    IECBasicStringArg& operator=(const IECBasicStringArg&) = delete;
    IECBasicStringArg& operator=(IECBasicStringArg&&) = delete;

    ~IECBasicStringArg() {
        if (copied_) ref_ = copy_;
    }

    operator Ref() noexcept {
        if (ref_.capacity() >= N) return ref_;
        bindCopy();
        return Ref(copy_);
    }

    operator Var<N>&() noexcept { return exact(std::is_same<Target, Var<N>>()); }

private:
    Var<N>& exact(std::true_type) noexcept { return *target_; }

    Var<N>& exact(std::false_type) noexcept {
        bindCopy();
        return copy_;
    }

    void bindCopy() noexcept {
        if (copied_) return;
        copy_ = ref_.get();
        copied_ = true;
    }

    Target* target_;
    Ref ref_;
    Var<N> copy_;
    bool copied_;
};

}  // namespace strucpp
