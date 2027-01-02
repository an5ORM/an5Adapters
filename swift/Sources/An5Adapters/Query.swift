import Foundation

/// A query's filters, ordering, paging, projection and eager loads.
///
/// Every field has a default, so `Query()` means the same thing an omitted filter means in
/// the other adapters: no filter, no order, no limit.
public struct Query {

    public var filter: Where?
    public var orderBy: [[String: String]]
    public var sortOrder: [[String: Any?]]
    public var skip: Int
    public var take: Int?
    public var select: [String]?
    public var include: Include?

    public init(
        filter: Where? = nil,
        orderBy: [[String: String]] = [],
        sortOrder: [[String: Any?]] = [],
        skip: Int = 0,
        take: Int? = nil,
        select: [String]? = nil,
        include: Include? = nil
    ) {
        self.filter = filter
        self.orderBy = orderBy
        self.sortOrder = sortOrder
        self.skip = max(0, skip)
        self.take = take
        self.select = select
        self.include = include
    }

    /// Appends a sort entry with explicit null placement (`NULLS FIRST` / `NULLS LAST`).
    public mutating func orderBy(_ column: String, _ direction: SortDirection = .asc, nulls: NullsOrder) {
        sortOrder.append([column: ["sort": direction.rawValue.lowercased(), "nulls": nulls.rawValue]])
    }

    /// Merges legacy `orderBy` entries with `sortOrder` entries so `SQLBuilder.orderBy` honors both.
    var resolvedOrderBy: Any {
        if sortOrder.isEmpty { return orderBy }
        if orderBy.isEmpty { return sortOrder }
        return orderBy.map { $0 as [String: Any?] } + sortOrder
    }

    /// The same query with a row cap, leaving the caller's query untouched.
    ///
    /// Mutating it instead would silently cap every later use of the value, so a
    /// `findFirst` would quietly limit a caller's subsequent `findMany`.
    public func limited(to take: Int?) -> Query {
        var copy = self
        copy.take = take
        return copy
    }

    // ─── Filter building ────────────────────────────────────────────────────────
    // Named after the operators they produce rather than Swift's own vocabulary, so a
    // filter reads the same in Swift as it does in every other AN5 client.

    /// `"age" >= 18`
    public static func gte(_ column: String, _ value: Any?) -> Where { [column: ["gte": value]] }
    /// `"age" <= 18`
    public static func lte(_ column: String, _ value: Any?) -> Where { [column: ["lte": value]] }
    /// `"age" > 18`
    public static func gt(_ column: String, _ value: Any?) -> Where { [column: ["gt": value]] }
    /// `"age" < 18`
    public static func lt(_ column: String, _ value: Any?) -> Where { [column: ["lt": value]] }
    /// `"name" == "Ada"`
    public static func equals(_ column: String, _ value: Any?, mode: String? = nil) -> Where {
        var ops: Where = ["equals": value]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"name" != "Ada"`
    public static func not(_ column: String, _ value: Any?, mode: String? = nil) -> Where {
        var ops: Where = ["not": value]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"name" contains "da"`
    public static func contains(_ column: String, _ value: String, mode: String? = nil) -> Where {
        var ops: Where = ["contains": value]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"name" startsWith "Ad"`
    public static func startsWith(_ column: String, _ value: String, mode: String? = nil) -> Where {
        var ops: Where = ["startsWith": value]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"name" endsWith "ce"`
    public static func endsWith(_ column: String, _ value: String, mode: String? = nil) -> Where {
        var ops: Where = ["endsWith": value]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"id"` is `NULL`.
    public static func isNull(_ column: String) -> Where { [column: NSNull()] }
    /// `"id"` is not `NULL`.
    public static func isNotNull(_ column: String) -> Where { [column: ["not": NSNull()]] }
    /// `"id"` in `values`; an empty list matches nothing.
    public static func `in`(_ column: String, _ values: [Any?], mode: String? = nil) -> Where {
        var ops: Where = ["in": values]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }
    /// `"id"` not in `values`; an empty list matches everything.
    public static func notIn(_ column: String, _ values: [Any?], mode: String? = nil) -> Where {
        var ops: Where = ["notIn": values]
        if let mode { ops["mode"] = mode }
        return [column: ops]
    }

    /// Any of `filters`; an empty list matches nothing.
    public static func or(_ filters: Where...) -> Where { ["OR": filters] }
    /// All of `filters`; an empty list matches everything.
    public static func and(_ filters: Where...) -> Where { ["AND": filters] }
    /// None of `filters`; an empty list matches everything.
    public static func not(_ filters: Where...) -> Where { ["NOT": filters] }

    // ─── Relation filter building ───────────────────────────────────────────────

    /// At least one related record matches `filter`.
    public static func some(_ relation: String, _ filter: Where = [:]) -> Where {
        [relation: ["some": filter]]
    }

    /// No related record matches `filter`.
    public static func none(_ relation: String, _ filter: Where = [:]) -> Where {
        [relation: ["none": filter]]
    }

    /// Every related record matches `filter` (vacuously true when zero related records exist).
    public static func every(_ relation: String, _ filter: Where) -> Where {
        [relation: ["every": filter]]
    }

    /// To-one related record matches `filter`, or does not exist when `filter` is `nil`.
    public static func `is`(_ relation: String, _ filter: Where?) -> Where {
        let payload: Any = filter.map { $0 as Any } ?? NSNull()
        return [relation: ["is": payload]]
    }

    /// To-one related record does not match `filter`, or exists when `filter` is `nil`.
    public static func isNot(_ relation: String, _ filter: Where?) -> Where {
        let payload: Any = filter.map { $0 as Any } ?? NSNull()
        return [relation: ["isNot": payload]]
    }
}

/// Which aggregates a query computes.
///
/// One type covers both a flat aggregate and a grouped one, because the metrics are the
/// same; `by` is what makes it a group.
public struct Aggregate {
    public var count = false
    public var countFields: [String] = []
    public var sum: [String] = []
    public var average: [String] = []
    public var minimum: [String] = []
    public var maximum: [String] = []
    public var filter: Where?
    public var having: Where?
    public var by: [String] = []
    public var orderBy: [[String: String]] = []
    public var sortOrder: [[String: Any?]] = []
    public var skip = 0
    public var take: Int?

    public init() {}

    /// Appends a grouped sort entry with explicit null placement (`NULLS FIRST` / `NULLS LAST`).
    public mutating func orderBy(_ column: String, _ direction: SortDirection = .asc, nulls: NullsOrder) {
        sortOrder.append([column: ["sort": direction.rawValue.lowercased(), "nulls": nulls.rawValue]])
    }

    /// Merges legacy `orderBy` entries with `sortOrder` entries so `SQLBuilder.orderBy` honors both.
    var resolvedOrderBy: Any {
        if sortOrder.isEmpty { return orderBy }
        if orderBy.isEmpty { return sortOrder }
        return orderBy.map { $0 as [String: Any?] } + sortOrder
    }

    public var isEmpty: Bool {
        !count && countFields.isEmpty && sum.isEmpty && average.isEmpty && minimum.isEmpty && maximum.isEmpty
    }
}

public enum SortDirection: String, Sendable {
    case asc = "ASC"
    case desc = "DESC"
}

/// Null placement option for explicit `ORDER BY` sorting.
public enum NullsOrder: String, Sendable {
    case first = "first"
    case last = "last"
}