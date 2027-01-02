import Foundation

/// CRUD and queries for one table, driven entirely by the registered metadata.
///
/// Rows come back as `[String: Any?]`, so this client stays independent of the schema and of
/// the generator — the same reason the other adapters' table clients work on untyped rows.
/// The generated client wraps them in its own model types.
public struct TableClient {

    public let adapter: An5Adapter
    public let model: String

    private var dialect: Dialect { adapter.dialect }
    private var metadata: Metadata { adapter.metadata }

    public init(adapter: An5Adapter, model: String) {
        self.adapter = adapter
        self.model = model
    }

    private var tableSQL: String { SQLBuilder.quoteTable(metadata.table(model), dialect: dialect) }

    /// `WITH (NOLOCK)` is an MSSQL hint; leaving it in makes every other dialect fail.
    private var noLock: String { dialect.supportsNoLock ? " WITH (NOLOCK)" : "" }

    // ─── Reads ──────────────────────────────────────────────────────────────────

    /// Every row, unfiltered.
    public func findMany() throws -> [Row] {
        try findMany(Query())
    }

    /// The rows matching `query`.
    public func findMany(_ query: Query) throws -> [Row] {
        let clause = try SQLBuilder.buildWhere(query.filter, dialect: dialect, model: model, metadata: metadata)
        let orderBy = SQLBuilder.orderBy(query.resolvedOrderBy, dialect: dialect)
        let relations = metadata.relations(model)
        let selected = query.select ?? []
        let includeKeys = collectIncludeKeys(query.include)
        let hasInclude = !includeKeys.isEmpty

        let columns: String
        if !selected.isEmpty && !hasRelationSelect(selected, relations) && !hasInclude {
            columns = "SELECT " + selected.map { dialect.quote($0) }.joined(separator: ", ")
        } else {
            columns = "SELECT *"
        }

        var sql = "\(columns) FROM \(tableSQL)\(noLock)"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        if !orderBy.isEmpty { sql += " \(orderBy)" }
        if query.take == 0 { return [] }
        sql += dialect.pagination(take: query.take, skip: query.skip, orderBy: orderBy)

        var rows = try adapter.query(sql, parameters(clause.parameters))
        if hasInclude, let include = query.include {
            try resolveIncludes(for: model, relations, rows: &rows, include: include)
        }
        if let select = query.select {
            if hasRelationSelect(select, relations) {
                try resolveIncludes(for: model, relations, rows: &rows, include: relationSelect(select, relations))
            }
            rows = rows.map { project($0, selected: select, preserve: includeKeys) }
        }
        return decodeVectorRows(rows)
    }

    /// The rows matching `filter`, with the optional refinements `query` adds.
    public func findMany(filter: Where, _ query: Query = Query()) throws -> [Row] {
        var copy = query
        copy.filter = filter
        return try findMany(copy)
    }

    /// The first matching row, or `nil`. Always limited to one row server-side.
    public func findFirst(_ query: Query) throws -> Row? {
        try findMany(query.limited(to: 1)).first
    }

    public func findFirst(filter: Where) throws -> Row? {
        try findFirst(Query(filter: filter))
    }

    /// The first matching row matching `filter`, with optional refinements `query` adds.
    public func findFirst(filter: Where, _ query: Query) throws -> Row? {
        var copy = query
        copy.filter = filter
        return try findFirst(copy)
    }

    /// The row `query` identifies, or `nil`.
    public func findUnique(_ query: Query) throws -> Row? {
        try findFirst(query)
    }

    /// The row `filter` identifies, or `nil`.
    public func findUnique(filter: Where) throws -> Row? {
        try findFirst(Query(filter: filter))
    }

    /// The row `filter` identifies, with optional refinements `query` adds, or `nil`.
    public func findUnique(filter: Where, _ query: Query) throws -> Row? {
        var copy = query
        copy.filter = filter
        return try findUnique(copy)
    }

    /// How many rows match.
    public func count(_ filter: Where? = nil) throws -> Int {
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata)
        var sql = "SELECT COUNT(*) AS cnt FROM \(tableSQL)\(noLock)"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        let rows = try adapter.query(sql, parameters(clause.parameters))
        guard let first = rows.first, let value = first.values.first else { return 0 }
        return (value as? NSNumber)?.intValue ?? 0
    }

    // ─── Writes ─────────────────────────────────────────────────────────────────

    /// Resolves the primary key field from explicit `isId` metadata or common naming conventions.
    private func resolveIdField() -> FieldMeta? {
        if let explicit = metadata.idField(model) {
            return explicit
        }
        let modelFields = metadata.fields(model)
        if let exact = modelFields.first(where: { $0.name == "id" }) {
            return exact
        }
        if let insensitive = modelFields.first(where: { $0.name.lowercased() == "id" }) {
            return insensitive
        }
        return modelFields.first { $0.name.hasSuffix("_id") || $0.name.hasSuffix("Id") }
    }

    private static let stringIdTypes: Set<String> = [
        "string", "str", "uuid", "uniqueidentifier",
        "nvarchar", "varchar", "char", "nchar",
        "text", "ntext", "citext",
    ]

    private static let duplicateCodePattern = #"\b(23505|2627|2601|1062|2067|1555)\b"#
    private static let duplicateCodes: Set<Int> = [2627, 2601, 1062, 2067, 1555]

    static func isStringIdType(_ rawType: String) -> Bool {
        var normalized = rawType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return false }

        // Strip trailing nullability clauses before delimiter stripping.
        for suffix in [" not null", " null"] where normalized.hasSuffix(suffix) {
            normalized.removeLast(suffix.count)
            normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // Strip leading pointer (`*`) and trailing optional/pointer (`?`, `*`) modifiers.
        while normalized.hasPrefix("*") {
            normalized.removeFirst()
            normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        while normalized.hasSuffix("?") || normalized.hasSuffix("*") {
            normalized.removeLast()
            normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // Strip parenthesized length/precision specs such as `NVARCHAR(255)` or `CHAR(36)`.
        if let parenIndex = normalized.firstIndex(of: "(") {
            normalized = String(normalized[..<parenIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        // Strip bracket modifiers such as `char[36]` or `string[]`, or surrounding brackets `[nvarchar]`.
        if normalized.hasPrefix("["), normalized.hasSuffix("]"), normalized.count > 2 {
            normalized = String(normalized.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        } else if let bracketIndex = normalized.firstIndex(of: "[") {
            normalized = String(normalized[..<bracketIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // Re-strip trailing modifiers exposed after removing `(...)` / `[...]`.
        for suffix in [" not null", " null"] where normalized.hasSuffix(suffix) {
            normalized.removeLast(suffix.count)
            normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        while normalized.hasSuffix("?") || normalized.hasSuffix("*") {
            normalized.removeLast()
            normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        return stringIdTypes.contains(normalized)
    }

    static func isStringIdField(_ field: FieldMeta) -> Bool {
        if let sqlType = field.sqlType, !sqlType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return isStringIdType(sqlType)
        }
        return isStringIdType(field.type)
    }

    static func isDuplicateKeyError(_ error: Error) -> Bool {
        let message = [error.localizedDescription, String(describing: error)]
            .joined(separator: " ")
            .lowercased()
        if message.contains("not null")
            || message.contains("foreign key")
            || message.contains("check constraint")
        {
            return false
        }
        let duplicatePhrases = [
            "unique constraint failed",
            "primary key constraint failed",
            "is not unique",
            "sqlite_constraint_unique",
            "sqlite_constraint_primarykey",
            "duplicate key value violates unique constraint",
            "violation of primary key constraint",
            "violation of unique key constraint",
            "cannot insert duplicate key",
            "duplicate entry",
        ]
        if duplicatePhrases.contains(where: { message.contains($0) }) {
            return true
        }
        if message.range(of: duplicateCodePattern, options: .regularExpression) != nil {
            return true
        }
        let nsError = error as NSError
        if duplicateCodes.contains(nsError.code) {
            return true
        }
        return false
    }

    /// Inserts a row and returns it, reading back server-side defaults and DB-generated keys.
    ///
    /// String primary keys without an explicit value receive a generated UUID, whereas
    /// numeric/auto-increment primary keys are retrieved from the database via `RETURNING *`,
    /// `OUTPUT INSERTED.*`, or a sorted fallback query.
    @discardableResult
    public func create(_ data: Values, _ query: Query = Query()) throws -> Row {
        var scalars = data
        let relationWrites = splitRelationWrites(scalars)
        for key in relationWrites.keys { scalars.removeValue(forKey: key) }

        let idField = resolveIdField()
        if let idField, Self.isStringIdField(idField) {
            let currentId = scalars[idField.name] ?? nil
            let missing = currentId == nil || currentId is NSNull || (currentId as? String) == ""
            if missing { scalars[idField.name] = UUID().uuidString }
        }
        let resolvedInputId = idField.flatMap { scalars[$0.name] ?? nil }
        let hasExplicitOrGeneratedId = resolvedInputId != nil && !(resolvedInputId is NSNull)

        let encoded = encodeVectorFields(scalars)
        var columns: [String] = []
        var values: [SQLValue] = []
        for column in encoded.keys.sorted() {
            // A null column is left out rather than bound as NULL: an unset column takes the
            // schema's DEFAULT, which is what the caller meant by leaving it out.
            guard let rawValue = encoded[column] ?? nil, !(rawValue is NSNull) else { continue }
            columns.append(column)
            values.append(SQLValue.encode(rawValue) ?? .null)
        }

        let placeholders = columns.map { _ in dialect.placeholder }.joined(separator: ", ")
        let quotedColumns = columns.map { dialect.quote($0) }.joined(separator: ", ")
        let baseInsertSQL: String
        if !columns.isEmpty {
            baseInsertSQL = "INSERT INTO \(tableSQL) (\(quotedColumns)) VALUES (\(placeholders))"
        } else {
            baseInsertSQL = "INSERT INTO \(tableSQL) DEFAULT VALUES"
        }

        var created: Row?
        if hasExplicitOrGeneratedId, let idField {
            try adapter.execute(baseInsertSQL, parameters(values))
            created = try findFirst(filter: [idField.name: resolvedInputId]) ?? scalars
        } else {
            switch dialect {
            case .postgres, .sqlite:
                let rows = decodeVectorRows(
                    try adapter.query("\(baseInsertSQL) RETURNING *", parameters(values))
                )
                created = rows.first
            case .mssql:
                let mssqlInsert = !columns.isEmpty
                    ? "INSERT INTO \(tableSQL) (\(quotedColumns)) OUTPUT INSERTED.* VALUES (\(placeholders))"
                    : "INSERT INTO \(tableSQL) OUTPUT INSERTED.* DEFAULT VALUES"
                do {
                    let rows = try adapter.query(mssqlInsert, parameters(values))
                    created = rows.first
                } catch {
                    let message = [error.localizedDescription, String(describing: error)]
                        .joined(separator: " ")
                        .lowercased()
                    guard message.contains("output clause without an into clause") else {
                        throw error
                    }
                    try adapter.execute(baseInsertSQL, parameters(values))
                }
            }

            if created == nil {
                var fallbackFilter: Where = [:]
                for (index, column) in columns.enumerated() {
                    if case .blob = values[index] { continue }
                    fallbackFilter[column] = values[index].unwrapped
                }
                var fallbackQuery = Query()
                if !fallbackFilter.isEmpty {
                    fallbackQuery.filter = fallbackFilter
                }
                if let idField {
                    fallbackQuery.orderBy = [[idField.name: "desc"]]
                }
                created = try findFirst(fallbackQuery) ?? scalars
            }
        }

        let resolved = created ?? scalars
        try applyRelationCreates(resolved, relationWrites: relationWrites)
        // `resolved` is never nil here, so the projection cannot come back empty either.
        return try projectAfterWrite(resolved, query) ?? resolved
    }

    /// Inserts many rows, one statement each.
    ///
    /// Row-at-a-time on purpose: a batch would share one parameter list, so a single bad row
    /// would lose every good row with it, and `skipDuplicates` has no meaning for a batch.
    @discardableResult
    public func createMany(_ rows: [Values], skipDuplicates: Bool = false) throws -> Int {
        var count = 0
        for row in rows {
            do {
                try create(row)
                count += 1
            } catch {
                if !skipDuplicates || !Self.isDuplicateKeyError(error) { throw error }
            }
        }
        return count
    }

    /// Updates the matching rows and returns the first of them re-read.
    @discardableResult
    public func update(filter: Where, data: Values, query: Query = Query()) throws -> Row? {
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata, prefix: "w_")
        var scalars = data
        let relationWrites = splitRelationWrites(scalars)
        for key in relationWrites.keys { scalars.removeValue(forKey: key) }

        var setParts: [String] = []
        var setValues: [SQLValue] = []
        for (column, value) in encodeVectorFields(scalars) {
            guard let value, !(value is NSNull) else { continue }
            SQLBuilder.appendUpdateSet(&setParts, &setValues, column: column, value: value, dialect: dialect)
        }

        if !setParts.isEmpty {
            var sql = "UPDATE \(tableSQL) SET \(setParts.joined(separator: ", "))"
            if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
            try adapter.execute(sql, parameters(setValues + clause.parameters))
        }

        let updated = try findFirst(Query(filter: filter))
        try applyRelationUpdates(updated, filter: filter, relationWrites: relationWrites)
        return try projectAfterWrite(updated, query)
    }

    /// Updates every matching row and gives back how many changed.
    @discardableResult
    public func updateMany(filter: Where?, data: Values) throws -> Int {
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata, prefix: "w_")
        var setParts: [String] = []
        var setValues: [SQLValue] = []
        for (column, value) in encodeVectorFields(data) {
            guard let value, !(value is NSNull) else { continue }
            SQLBuilder.appendUpdateSet(&setParts, &setValues, column: column, value: value, dialect: dialect)
        }
        guard !setParts.isEmpty else { return 0 }

        var sql = "UPDATE \(tableSQL) SET \(setParts.joined(separator: ", "))"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        return try adapter.execute(sql, parameters(setValues + clause.parameters))
    }

    /// Deletes the matching rows and returns the one that was there first, or `nil` when unmatched.
    @discardableResult
    public func delete(filter: Where, query: Query = Query()) throws -> Row? {
        guard !filter.isEmpty else {
            throw An5Error.invalidQuery("delete requires a non-empty filter")
        }
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata)
        guard !clause.isEmpty else {
            throw An5Error.invalidQuery("delete requires a non-empty filter")
        }
        var lookup = query
        lookup.filter = filter
        guard let existing = try findFirst(lookup) else {
            return nil
        }
        try deleteMany(filter: filter)
        return existing
    }

    /// Deletes every matching row, or the whole table when `filter` is `nil`.
    @discardableResult
    public func deleteMany(filter: Where? = nil) throws -> Int {
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata)
        var sql = "DELETE FROM \(tableSQL)"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        return try adapter.execute(sql, parameters(clause.parameters))
    }

    /// Updates the matching row when it exists, creates it otherwise.
    @discardableResult
    public func upsert(filter: Where, create: Values, update: Values, query: Query = Query()) throws -> Row {
        if let existing = try findFirst(filter: filter) {
            if let updated = try self.update(filter: filter, data: update, query: query) {
                return updated
            }
            return try projectAfterWrite(existing, query) ?? existing
        }
        return try self.create(create, query)
    }

    // ─── Aggregation ────────────────────────────────────────────────────────────

    private func validateAggregateFields(_ aggregate: Aggregate) throws {
        let hasFields = metadata.hasFields(model)
        for field in aggregate.countFields {
            try validateAggregateField(field, context: "_count", hasFields: hasFields)
        }
        for (context, fields) in [
            ("_sum", aggregate.sum),
            ("_avg", aggregate.average),
            ("_min", aggregate.minimum),
            ("_max", aggregate.maximum),
        ] {
            for field in fields {
                try validateAggregateField(field, context: context, hasFields: hasFields)
            }
        }
    }

    private func validateAggregateField(_ field: String, context: String, hasFields: Bool) throws {
        if field == "_all" {
            guard context == "_count" else {
                throw An5Error.invalidQuery("'_all' is only valid inside '_count', not '\(context)'")
            }
            return
        }
        if hasFields && !metadata.hasField(model, field) {
            throw An5Error.invalidQuery("unknown field '\(field)' on model '\(model)' in \(context)")
        }
    }

    /// One row of aggregate values, keyed `_count`, `_sum_<field>` and so on.
    public func aggregate(_ aggregate: Aggregate) throws -> Row {
        try validateAggregateFields(aggregate)
        let expressions = selectExpressions(aggregate, includeCount: aggregate.count)
        guard !expressions.isEmpty else {
            throw An5Error.invalidQuery("aggregate requires at least one aggregator column")
        }
        let clause = try SQLBuilder.buildWhere(aggregate.filter, dialect: dialect, model: model, metadata: metadata)
        var sql = "SELECT \(expressions.joined(separator: ", ")) FROM \(tableSQL)"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        return try adapter.query(sql, parameters(clause.parameters)).first ?? [:]
    }

    /// One row per group, each carrying the group's `_count` and aggregates.
    public func groupBy(_ aggregate: Aggregate) throws -> [Row] {
        guard !aggregate.by.isEmpty else {
            throw An5Error.invalidQuery("groupBy requires at least one 'by' column")
        }
        let hasFields = metadata.hasFields(model)
        for byField in aggregate.by {
            try validateAggregateField(byField, context: "by", hasFields: hasFields)
        }
        try validateAggregateFields(aggregate)

        let clause = try SQLBuilder.buildWhere(aggregate.filter, dialect: dialect, model: model, metadata: metadata)
        let having = try SQLBuilder.buildHaving(aggregate.having, dialect: dialect, byFields: aggregate.by, model: model, metadata: metadata)
        let byColumns = aggregate.by.map { dialect.quote($0) }.joined(separator: ", ")
        // Counted unconditionally: a group is only useful next to its size, and a group whose
        // rows were all filtered out still has to come back as a zero rather than disappear.
        var expressions = ["COUNT(*) AS _count"]
        expressions += selectExpressions(aggregate, includeCount: false)

        var sql = "SELECT \(byColumns), \(expressions.joined(separator: ", ")) FROM \(tableSQL)"
        if !clause.isEmpty { sql += " WHERE \(clause.sql)" }
        sql += " GROUP BY \(byColumns)"
        if !having.isEmpty { sql += " HAVING \(having.sql)" }

        var orderBy = SQLBuilder.orderBy(aggregate.resolvedOrderBy, dialect: dialect)
        let paging = aggregate.take != nil || aggregate.skip > 0
        if orderBy.isEmpty && paging {
            // Paging an unordered result gives an arbitrary slice of the groups; ordering by
            // the group columns at least makes the same query return the same slice.
            orderBy = "ORDER BY \(byColumns)"
        }
        if !orderBy.isEmpty { sql += " \(orderBy)" }
        if aggregate.take == 0 { return [] }
        if paging {
            sql += dialect.pagination(take: aggregate.take, skip: aggregate.skip, orderBy: orderBy)
        }
        return try adapter.query(sql, parameters(clause.parameters + having.parameters))
    }

    private func selectExpressions(_ aggregate: Aggregate, includeCount: Bool) -> [String] {
        var expressions: [String] = []
        let wantAll = includeCount || aggregate.countFields.contains("_all")
        if wantAll { expressions.append("COUNT(*) AS _count") }
        var seenCountFields: Set<String> = []
        for field in aggregate.countFields where field != "_all" && !field.isEmpty {
            if seenCountFields.insert(field).inserted {
                expressions.append("COUNT(\(dialect.quote(field))) AS _count_\(field)")
            }
        }
        for (function, fields) in [("SUM", aggregate.sum), ("AVG", aggregate.average), ("MIN", aggregate.minimum), ("MAX", aggregate.maximum)] {
            for field in fields {
                expressions.append("\(function)(\(dialect.quote(field))) AS _\(function.lowercased())_\(field)")
            }
        }
        return expressions
    }

    // ─── Vector search & indexing ───────────────────────────────────────────────

    /// Indexes non-null relational vector rows (plus optional `textField`) into the attached external vector store in batches.
    @discardableResult
    public func indexVectors(
        vectorField: String = "embedding",
        filter: Where? = nil,
        take: Int? = nil,
        batchSize: Int = 200,
        collection: String? = nil,
        namespace: String? = nil,
        textField: String? = nil
    ) throws -> Int {
        guard let store = adapter.vectorStore else {
            throw An5Error.configuration("No vector store configured on this adapter.")
        }
        guard adapter.hasRelationalEngine else {
            throw An5Error.configuration(
                "indexVectors requires a relational database, but this adapter is vector-only."
            )
        }
        let trimmedField = vectorField.trimmingCharacters(in: .whitespacesAndNewlines)
        let field = trimmedField.isEmpty ? "embedding" : trimmedField
        let trimmedTextField = textField?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTextField = (trimmedTextField?.isEmpty == false) ? trimmedTextField : nil
        let chunk = batchSize > 0 ? batchSize : 200
        let pk = resolveIdField()?.name ?? "id"
        let colOverride: String? = {
            if let col = collection?.trimmingCharacters(in: .whitespacesAndNewlines), !col.isEmpty {
                return col
            }
            if let ns = namespace?.trimmingCharacters(in: .whitespacesAndNewlines), !ns.isEmpty {
                return ns
            }
            return nil
        }()

        let rows = try findMany(Query(filter: filter, take: take))
        var indexed = 0
        var start = 0
        while start < rows.count {
            let end = min(rows.count, start + chunk)
            var batch: [VectorRecord] = []
            batch.reserveCapacity(end - start)
            for row in rows[start..<end] {
                guard let decoded = SqliteVectors.decode(cell(row, field)), !decoded.isEmpty else {
                    continue
                }
                guard let rid = scalarString(cell(row, pk)), !rid.isEmpty else {
                    continue
                }
                let meta: [String: String] = [
                    store.idField: rid,
                    store.modelField: model,
                ]
                let rowText = resolvedTextField.flatMap { scalarString(cell(row, $0)) }
                batch.append(VectorRecord(id: "\(model):\(rid)", vector: decoded, metadata: meta, text: rowText))
            }
            if !batch.isEmpty {
                indexed += try store.upsert(batch, collection: colOverride)
            }
            start = end
        }
        return indexed
    }

    private func scalarString(_ value: Any?) -> String? {
        switch value {
        case nil, is NSNull:
            return nil
        case let s as String:
            return s.isEmpty ? nil : s
        case let uuid as UUID:
            return uuid.uuidString
        case let n as NSNumber:
            return n.stringValue
        case let i as Int:
            return String(i)
        case let i64 as Int64:
            return String(i64)
        default:
            let s = String(describing: value!)
            return s.isEmpty ? nil : s
        }
    }

    private func searchViaVectorStore(
        _ store: HttpVectorStoreClient,
        vector: [Double]?,
        text: String?,
        take: Int,
        metric: DistanceMetric,
        collection: String?,
        namespace: String?,
        alpha: Double?,
        rrfK: Int?,
        rerank: Bool?,
        includeText: Bool?
    ) throws -> [Row] {
        let limit = take > 0 ? take : 10
        let trimmedText = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasText = !(trimmedText?.isEmpty ?? true)
        let hasVec = !(vector?.isEmpty ?? true)
        let colOverride: String? = {
            if let col = collection?.trimmingCharacters(in: .whitespacesAndNewlines), !col.isEmpty {
                return col
            }
            if let ns = namespace?.trimmingCharacters(in: .whitespacesAndNewlines), !ns.isEmpty {
                return ns
            }
            return nil
        }()
        let hits: [VectorSearchHit]
        if hasText {
            guard store.provider == .nbase else {
                throw An5Error.configuration("Text or hybrid vectorSearch requires an NBase vector store.")
            }
            if hasVec {
                hits = try store.searchHybrid(
                    vector,
                    text: text,
                    k: limit,
                    distanceMetric: metric.rawValue,
                    alpha: alpha,
                    rrfK: rrfK,
                    rerank: rerank,
                    includeText: includeText,
                    collection: colOverride
                )
            } else {
                hits = try store.searchText(
                    text ?? "",
                    k: limit,
                    includeText: includeText,
                    rerank: rerank,
                    collection: colOverride
                )
            }
        } else {
            hits = try store.search(
                vector ?? [],
                k: limit,
                distanceMetric: metric.rawValue,
                collection: collection,
                namespace: namespace
            )
        }
        if !adapter.hasRelationalEngine {
            return hits.map { hit in
                var row: Row = [:]
                if let meta = hit.metadata {
                    for (k, v) in meta {
                        row[k] = v
                    }
                }
                row["id"] = hit.id
                row["distance"] = hit.distance
                return row
            }
        }

        var ids: [String] = []
        var distances: [String: Double] = [:]
        ids.reserveCapacity(hits.count)
        distances.reserveCapacity(hits.count)
        for hit in hits {
            var rid = hit.metadata?[store.idField] ?? ""
            if rid.isEmpty {
                if let colon = hit.id.firstIndex(of: ":") {
                    rid = String(hit.id[hit.id.index(after: colon)...])
                } else {
                    rid = hit.id
                }
            }
            guard !rid.isEmpty, distances[rid] == nil else { continue }
            ids.append(rid)
            distances[rid] = hit.distance
        }
        guard !ids.isEmpty else { return [] }

        let pkMeta = resolveIdField()
        let pk = pkMeta?.name ?? "id"
        let parseNumeric = pkMeta.map { !Self.isStringIdField($0) } ?? false
        let phs = Array(repeating: dialect.placeholder, count: ids.count)
        var bindParams: [SQLValue] = []
        bindParams.reserveCapacity(ids.count)
        for rid in ids {
            if parseNumeric, let num = Int64(rid) {
                bindParams.append(.integer(num))
            } else {
                bindParams.append(.text(rid))
            }
        }

        let sql = "SELECT * FROM \(tableSQL)\(noLock) WHERE \(dialect.quote(pk)) IN (\(phs.joined(separator: ", ")))"
        let rows = try adapter.query(sql, parameters(bindParams))
        var byKey: [String: Row] = [:]
        byKey.reserveCapacity(rows.count)
        for row in rows {
            if let key = scalarString(cell(row, pk)) {
                byKey[key] = row
            }
        }

        var hydrated: [Row] = []
        hydrated.reserveCapacity(min(ids.count, limit))
        for rid in ids {
            guard var row = byKey[rid] else { continue }
            row["distance"] = distances[rid]
            hydrated.append(row)
            if hydrated.count >= limit { break }
        }
        return decodeVectorRows(hydrated)
    }

    /// The rows nearest `vector`, routing through an attached external `HttpVectorStoreClient`
    /// when configured, the database's native vector functions where supported, and in-memory
    /// scoring otherwise.
    ///
    /// SQLite has no vector operators at all, so it goes straight to the fallback rather than
    /// building SQL that will only throw.
    public func vectorSearch(
        _ vector: [Double]? = nil,
        take: Int = 10,
        filter: Where? = nil,
        vectorField: String = "embedding",
        metric: DistanceMetric = .cosine,
        collection: String? = nil,
        namespace: String? = nil,
        text: String? = nil,
        alpha: Double? = nil,
        rrfK: Int? = nil,
        rerank: Bool? = nil,
        includeText: Bool? = nil
    ) throws -> [Row] {
        let limit = take > 0 ? take : 10
        let hasVec = !(vector?.isEmpty ?? true)
        let hasText = !(text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        guard hasVec || hasText else {
            throw An5Error.invalidQuery("vectorSearch requires a query vector or non-empty text.")
        }
        if let store = adapter.vectorStore {
            do {
                return try searchViaVectorStore(
                    store,
                    vector: vector,
                    text: text,
                    take: limit,
                    metric: metric,
                    collection: collection,
                    namespace: namespace,
                    alpha: alpha,
                    rrfK: rrfK,
                    rerank: rerank,
                    includeText: includeText
                )
            } catch {
                if !adapter.hasRelationalEngine || !hasVec || hasText {
                    throw error
                }
            }
        } else if hasText {
            throw An5Error.configuration("Text or hybrid vectorSearch requires an NBase vector store.")
        }
        guard let vec = vector, !vec.isEmpty else {
            throw An5Error.invalidQuery("vectorSearch requires a query vector when NBase is unavailable.")
        }

        let field = vectorField.isEmpty ? "embedding" : vectorField
        let clause = try SQLBuilder.buildWhere(filter, dialect: dialect, model: model, metadata: metadata)
        let quotedField = dialect.quote(field)

        if dialect == .sqlite {
            // SQLite has no vector operator, so the ranking runs through sqlite-vec, a
            // registered distance function or json_each, whichever this driver supports.
            if let ranked = try sqliteVectorSearch(
                vec, take: limit, field: field, metric: metric, clause: clause
            ) {
                return ranked
            }
            // No in-database strategy: score the column in Swift instead.
            return try vectorSearchInMemory(
                vec, take: limit, filter: filter, field: field, metric: metric
            )
        }

        do {
            let sql: String
            let values: [SQLValue] = [.text(Vectors.format(vec))]
            if dialect == .postgres {
                let op = metric == .euclidean ? "<->" : (metric == .dot ? "<#>" : "<=>")
                sql = "SELECT *, (\(quotedField) \(op) \(dialect.placeholder)::vector) AS distance"
                    + " FROM \(tableSQL) WHERE \(quotedField) IS NOT NULL"
                    + (clause.isEmpty ? "" : " AND (\(clause.sql))")
                    + " ORDER BY distance ASC LIMIT \(limit)"
            } else {
                let dimension = vec.count
                sql = "SELECT TOP (\(limit)) *, VECTOR_DISTANCE('\(metric.rawValue)',"
                    + " CAST(\(quotedField) AS VECTOR(\(dimension), float32)),"
                    + " CAST(\(dialect.placeholder) AS VECTOR(\(dimension), float32))) AS distance"
                    + " FROM \(tableSQL)\(noLock)"
                    + " WHERE \(quotedField) IS NOT NULL"
                    + (clause.isEmpty ? "" : " AND (\(clause.sql))")
                    + " ORDER BY distance ASC"
            }
            return try adapter.query(sql, parameters(values + clause.parameters))
        } catch {
            // The engine may have no vector extension installed at all. Falling through to the
            // in-memory path is the documented behaviour, not a silent success.
            return try vectorSearchInMemory(vec, take: limit, filter: filter, field: field, metric: metric)
        }
    }

    /// SQLite ranks a `VECTOR(n)` column inside the database.
    ///
    /// Returns `nil` when the connection offers no strategy, so the caller falls back to
    /// scoring in Swift.
    private func sqliteVectorSearch(
        _ vector: [Double],
        take: Int,
        field: String,
        metric: DistanceMetric,
        clause: WhereClause
    ) throws -> [Row]? {
        guard !vector.isEmpty else { return [] }
        let capabilities = adapter.sqliteCapabilities
        let declared = (try? adapter.queryColumnType(table: metadata.table(model), column: field)) ?? nil
        let tail = clause.isEmpty ? "" : " WHERE \(clause.sql)"
        let column = dialect.quote(field)

        for strategy in SqliteVectors.plan(
            capabilities: capabilities, declaredType: declared, preference: adapter.vectorStrategy
        ) {
            if strategy == SqliteVectors.strategySQL {
                let binary = try adapter.query("SELECT 1 FROM \(tableSQL)"
                    + (tail.isEmpty ? " WHERE " : tail + " AND ")
                    + "typeof(\(column)) = 'blob' LIMIT 1", parameters(clause.parameters))
                if !binary.isEmpty { continue }
            }
            var bind: [SQLValue] = []
            guard let sql = SqliteVectors.rankingQuery(
                strategy: strategy, metric: metric, table: tableSQL, column: column,
                vector: vector, take: take, tail: tail,
                placeholder: dialect.placeholder, bind: &bind
            ) else { continue }
            // The strategy's own placeholders sit inside the ranked subquery, so their values
            // lead the list; the caller's WHERE values follow, because its placeholders do too.
            guard let rows = try? adapter.query(sql, parameters(bind + clause.parameters)) else {
                // The connection advertised the capability but the query failed, e.g. an
                // extension that did not really load. The next strategy is cheaper than
                // reporting the failure.
                continue
            }
            return decodeVectorRows(rows)
        }
        return nil
    }

    /// The `VECTOR(n)` columns of this model, from the generated metadata.
    private var vectorFields: [String] {
        metadata.fields(model).filter(SqliteVectors.isVectorField).map(\.name)
    }

    /// Encodes every `VECTOR(n)` value on its way into SQLite.
    ///
    /// The column holds a float32 BLOB, which is a third of the size of the JSON text it
    /// replaces. Values that already arrived as text or bytes are left alone, so rows written
    /// by an older version stay readable.
    private func encodeVectorFields(_ values: Values) -> Values {
        guard dialect == .sqlite else { return values }
        let names = vectorFields
        guard !names.isEmpty else { return values }
        var out = values
        for name in names {
            guard let value = out[name], SqliteVectors.needsEncoding(value),
                  let decoded = SqliteVectors.decode(value) else { continue }
            out[name] = SqliteVectors.encode(decoded)
        }
        return out
    }

    /// Decodes `VECTOR(n)` columns back into arrays of numbers after a read.
    private func decodeVectorRows(_ rows: [Row]) -> [Row] {
        guard dialect == .sqlite, !rows.isEmpty else { return rows }
        let names = vectorFields
        guard !names.isEmpty else { return rows }
        return rows.map { row in
            var out = row
            for name in names where out[name] != nil {
                guard let decoded = SqliteVectors.decode(out[name] ?? nil) else { continue }
                out[name] = decoded
            }
            return out
        }
    }

    private func vectorSearchInMemory(
        _ vector: [Double],
        take: Int,
        filter: Where?,
        field: String,
        metric: DistanceMetric
    ) throws -> [Row] {
        let rows = try findMany(Query(filter: filter))
        var scored: [(row: Row, distance: Double)] = []
        for row in rows {
            guard let stored = SqliteVectors.decode(cell(row, field), expectedLength: vector.count)
            else { continue }
            scored.append((row, DistanceMetric.distance(metric, vector, stored)))
        }
        scored.sort { $0.distance < $1.distance }
        return scored.prefix(take).map { entry -> Row in
            var row = entry.row
            row["distance"] = entry.distance
            return row
        }
    }

    // ─── Relations ──────────────────────────────────────────────────────────────

    private func parseIncludePageBound(_ raw: Any?, field: String, relKey: String) throws -> Int? {
        guard let raw else { return nil }
        if raw is Bool {
            throw An5Error.invalidQuery("include.\(field) for relation '\(relKey)' must be a non-negative integer")
        }
        let value: Int
        if let i = raw as? Int {
            value = i
        } else if let i64 = raw as? Int64 {
            value = Int(i64)
        } else if let num = raw as? NSNumber {
            value = num.intValue
        } else {
            throw An5Error.invalidQuery("include.\(field) for relation '\(relKey)' must be a non-negative integer")
        }
        if value < 0 {
            throw An5Error.invalidQuery("include.\(field) for relation '\(relKey)' cannot be negative: \(value)")
        }
        return value
    }

    private func collectIncludeKeys(_ include: Include?) -> [String] {
        guard let include else { return [] }
        return include.compactMap { key, val in
            guard let val else { return nil }
            if let flag = val as? Bool, !flag { return nil }
            return key
        }
    }

    private func asIncludeDict(_ raw: Any?) -> [String: Any?]? {
        if let dict = raw as? [String: Any?] { return dict }
        if let dict = raw as? [String: Any] { return dict.mapValues { Optional<Any>.some($0) } }
        return nil
    }

    private func parseCountTargets(
        for modelName: String,
        _ relations: [String: RelationDef],
        spec: Any?
    ) throws -> [(relKey: String, relation: RelationDef, where: Where?)] {
        guard let spec else { return [] }
        if let flag = spec as? Bool {
            guard flag else { return [] }
            return relations
                .filter { $0.value.isMany }
                .sorted { $0.key < $1.key }
                .map { ($0.key, $0.value, nil) }
        }
        guard let rawDict = asIncludeDict(spec) else {
            throw An5Error.invalidQuery("Invalid _count payload for model '\(modelName)'")
        }
        let selection: [String: Any?]
        if rawDict.keys.contains("select") {
            if rawDict.count > 1 {
                throw An5Error.invalidQuery("Unknown option alongside 'select' in _count for model '\(modelName)'")
            }
            guard let selRaw = rawDict["select"] ?? nil else { return [] }
            guard let selDict = asIncludeDict(selRaw) else {
                throw An5Error.invalidQuery("_count.select for model '\(modelName)' must be a dictionary")
            }
            selection = selDict
        } else {
            selection = rawDict
        }

        var targets: [(String, RelationDef, Where?)] = []
        for (relKey, rawVal) in selection.sorted(by: { $0.key < $1.key }) {
            guard let rawVal else { continue }
            if let flag = rawVal as? Bool, !flag { continue }
            guard let relation = relations[relKey], relation.isMany else {
                throw An5Error.invalidQuery("Unknown or non-list relation '\(relKey)' in _count for model '\(modelName)'")
            }
            var countWhere: Where? = nil
            if let flag = rawVal as? Bool, flag {
                countWhere = nil
            } else if let optDict = asIncludeDict(rawVal) {
                for (optKey, optVal) in optDict {
                    guard optKey == "where" else {
                        throw An5Error.invalidQuery("Unsupported option '\(optKey)' in _count.\(relKey)")
                    }
                    countWhere = asIncludeDict(optVal)
                }
            } else {
                throw An5Error.invalidQuery("Unsupported _count option for relation '\(relKey)' on '\(modelName)'")
            }
            targets.append((relKey, relation, countWhere))
        }
        return targets
    }

    /// Eager-loads relations onto rows already fetched.
    private func resolveIncludes(
        for modelName: String,
        _ relations: [String: RelationDef],
        rows: inout [Row],
        include: Include
    ) throws {
        guard !rows.isEmpty, !include.isEmpty else { return }

        for (key, value) in include {
            guard let value else { continue }
            if let flag = value as? Bool, !flag { continue }

            if key == "_count" {
                try applyRelationCounts(for: modelName, relations, rows: &rows, spec: value)
                continue
            }
            guard let relation = relations[key] else { continue }

            let isMany = relation.isMany
            let (matchKey, joinKey) = metadata.relationKeys(modelName, relation)
            let options = asIncludeDict(value) ?? [:]
            let skipVal = try parseIncludePageBound(options["skip"] ?? nil, field: "skip", relKey: key) ?? 0
            let takeVal = try parseIncludePageBound(options["take"] ?? nil, field: "take", relKey: key)

            let uniqueKeys = uniqueValues(rows, column: joinKey)
            guard !uniqueKeys.isEmpty, !(isMany && takeVal == 0) else {
                for index in rows.indices {
                    if isMany {
                        rows[index][key] = [Row]()
                    } else {
                        rows[index].updateValue(nil, forKey: key)
                    }
                }
                continue
            }

            var nested = Query()
            let baseFilter: Where = [matchKey: ["in": uniqueKeys]]
            if let extra = asIncludeDict(options["where"] ?? nil), !extra.isEmpty {
                nested.filter = ["AND": [baseFilter, extra]]
            } else {
                nested.filter = baseFilter
            }
            nested.orderBy = SQLBuilder.orderEntries(cell(options, "orderBy"))

            let related = try adapter.table(relation.modelName).findMany(nested)

            var groups: [String: [Int]] = [:]
            for (idx, row) in related.enumerated() {
                groups[groupKey(cell(row, matchKey)), default: []].append(idx)
            }

            var slicedByKey: [String: [Int]] = [:]
            var surviving: [Row] = []
            var origToSurviving: [Int: Int] = [:]
            for (k, bucket) in groups {
                var picked: [Int] = []
                if isMany {
                    if skipVal < bucket.count {
                        for i in skipVal..<bucket.count {
                            if let cap = takeVal, picked.count >= cap { break }
                            picked.append(bucket[i])
                        }
                    }
                } else if let firstIdx = bucket.first {
                    picked.append(firstIdx)
                }
                slicedByKey[k] = picked
                for idx in picked where origToSurviving[idx] == nil {
                    origToSurviving[idx] = surviving.count
                    surviving.append(related[idx])
                }
            }

            let nestedInclude = asIncludeDict(options["include"] ?? nil)
            let childRelations = metadata.relations(relation.modelName)
            if let nestedInclude, !surviving.isEmpty {
                try resolveIncludes(
                    for: relation.modelName,
                    childRelations,
                    rows: &surviving,
                    include: nestedInclude
                )
            }
            let nestedSelect = options["select"] as? [String]
            if let nestedSelect, !surviving.isEmpty, hasRelationSelect(nestedSelect, childRelations) {
                try resolveIncludes(
                    for: relation.modelName,
                    childRelations,
                    rows: &surviving,
                    include: relationSelect(nestedSelect, childRelations)
                )
            }

            let preserveNested = collectIncludeKeys(nestedInclude)
            if let nestedSelect {
                for i in surviving.indices {
                    surviving[i] = project(surviving[i], selected: nestedSelect, preserve: preserveNested)
                }
            }

            for index in rows.indices {
                let matchedOrig = slicedByKey[groupKey(cell(rows[index], joinKey))] ?? []
                let matched = matchedOrig.compactMap { origToSurviving[$0].map { surviving[$0] } }
                if isMany {
                    rows[index][key] = matched
                } else if let first = matched.first {
                    rows[index][key] = first
                } else {
                    rows[index].updateValue(nil, forKey: key)
                }
            }
        }
    }

    private func applyRelationCounts(
        for modelName: String,
        _ relations: [String: RelationDef],
        rows: inout [Row],
        spec: Any?
    ) throws {
        for index in rows.indices {
            if !(rows[index]["_count"] is [String: Int]) {
                rows[index]["_count"] = [String: Int]()
            }
        }
        let targets = try parseCountTargets(for: modelName, relations, spec: spec)
        for target in targets {
            let (matchKey, joinKey) = metadata.relationKeys(modelName, target.relation)
            let uniqueKeys = uniqueValues(rows, column: joinKey)
            guard !uniqueKeys.isEmpty else {
                for index in rows.indices {
                    var totals = rows[index]["_count"] as? [String: Int] ?? [:]
                    totals[target.relKey] = 0
                    rows[index]["_count"] = totals
                }
                continue
            }
            let baseFilter: Where = [matchKey: ["in": uniqueKeys]]
            let countFilter: Where
            if let extra = target.where, !extra.isEmpty {
                countFilter = ["AND": [baseFilter, extra]]
            } else {
                countFilter = baseFilter
            }
            let related = try adapter.table(target.relation.modelName).findMany(filter: countFilter)
            var counts: [String: Int] = [:]
            for row in related {
                let key = groupKey(cell(row, matchKey))
                counts[key, default: 0] += 1
            }
            for index in rows.indices {
                let key = groupKey(cell(rows[index], joinKey))
                var totals = rows[index]["_count"] as? [String: Int] ?? [:]
                totals[target.relKey] = counts[key] ?? 0
                rows[index]["_count"] = totals
            }
        }
    }

    /// The relation objects in a write payload, keyed by relation name.
    private func splitRelationWrites(_ data: Values) -> [String: Any?] {
        let relations = metadata.relations(model)
        return data.filter { relations[$0.key] != nil && $0.value is [String: Any?] }
    }

    private func applyRelationCreates(_ parent: Row, relationWrites: [String: Any?]) throws {
        let relations = metadata.relations(model)
        for (key, value) in relationWrites {
            guard let relation = relations[key], let write = value as? [String: Any?] else { continue }
            guard let create = write["create"] else { continue }
            for item in asRows(create) {
                var merged = item
                merged[relation.foreignKey] = parent[relation.localKey]
                try adapter.table(relation.modelName).create(merged)
            }
        }
    }

    private func applyRelationUpdates(
        _ parent: Row?,
        filter: Where,
        relationWrites: [String: Any?]
    ) throws {
        let relations = metadata.relations(model)
        for (key, value) in relationWrites {
            guard let relation = relations[key], let write = value as? [String: Any?] else { continue }
            let child = adapter.table(relation.modelName)

            if let create = write["create"] {
                for item in asRows(create) {
                    var merged = item
                    merged[relation.foreignKey] = parent?[relation.localKey]
                    try child.create(merged)
                }
            }
            if let update = write["update"] as? [String: Any?] {
                let spec = update
                // Falls back to the parent's filter, never to "no filter": a relation update
                // with no filter of its own would otherwise rewrite every related row.
                let nestedFilter = (spec["where"] as? Where) ?? filter
                let nestedData = (spec["data"] as? Values) ?? [:]
                try child.update(filter: nestedFilter, data: nestedData)
            }
            if let disconnect = write["disconnect"] as? Where {
                try child.updateMany(filter: disconnect, data: [relation.foreignKey: NSNull()])
            }
        }
    }

    private func projectAfterWrite(_ row: Row?, _ query: Query) throws -> Row? {
        guard let row else { return nil }
        var rows = [row]
        let relations = metadata.relations(model)
        let includeKeys = collectIncludeKeys(query.include)
        if !includeKeys.isEmpty, let include = query.include {
            try resolveIncludes(for: model, relations, rows: &rows, include: include)
        }
        if let select = query.select {
            try resolveIncludes(for: model, relations, rows: &rows, include: relationSelect(select, relations))
            return project(rows[0], selected: select, preserve: includeKeys)
        }
        return rows[0]
    }

    // ─── Helpers ────────────────────────────────────────────────────────────────

    /// Already-encoded values on their way to the adapter's untyped entry point.
    private func parameters(_ values: [SQLValue]) -> [Any?] {
        values.map { $0.unwrapped }
    }

    private func hasRelationSelect(_ selected: [String], _ relations: [String: RelationDef]) -> Bool {
        selected.contains { $0 == "_count" || relations[$0] != nil }
    }

    private func relationSelect(_ selected: [String], _ relations: [String: RelationDef]) -> Include {
        var include: Include = [:]
        for field in selected where field == "_count" || relations[field] != nil {
            include[field] = true
        }
        return include
    }

    private func project(_ row: Row, selected: [String], preserve: [String] = []) -> Row {
        guard !selected.isEmpty else { return row }
        var projected: Row = [:]
        for field in selected where row.keys.contains(field) { projected[field] = row[field] }
        for extra in preserve where row.keys.contains(extra) && !projected.keys.contains(extra) {
            projected[extra] = row[extra]
        }
        if let count = row["_count"], !projected.keys.contains("_count") { projected["_count"] = count }
        return projected
    }

    private func uniqueValues(_ rows: [Row], column: String) -> [Any?] {
        var seen = Set<String>()
        var values: [Any?] = []
        for row in rows {
            guard let value = cell(row, column), !(value is NSNull) else { continue }
            // Numbers are normalised so a key read as an Int in one row and a Double in the
            // next does not become two `IN` values for the same row.
            let key: String
            if let number = value as? NSNumber { key = "\(number.doubleValue)" } else { key = text(value) }
            if seen.insert(key).inserted { values.append(value) }
        }
        return values
    }

    /// A cell's value, flattened.
    ///
    /// A `[String: Any?]` lookup yields `Any??` — an absent column and a `NULL` column are
    /// different things — and threading that double optional through every relation lookup
    /// is where a `NULL` foreign key quietly stops matching its rows.
    private func cell(_ row: Row, _ column: String) -> Any? {
        row[column] ?? nil
    }

    private func groupKey(_ value: Any?) -> String {
        guard let value, !(value is NSNull) else { return "\u{0}null" }
        if let number = value as? NSNumber { return "\(number.doubleValue)" }
        return text(value)
    }

    /// A value rendered as text for a join key, with no optional's debug decoration.
    private func text(_ value: Any) -> String {
        if let text = value as? String { return text }
        if let uuid = value as? UUID { return uuid.uuidString }
        if let data = value as? Foundation.Data { return data.base64EncodedString() }
        return String(describing: value)
    }

    private func asRows(_ value: Any?) -> [Values] {
        if let rows = value as? [Values] { return rows }
        if let row = value as? Values { return [row] }
        return []
    }
}
