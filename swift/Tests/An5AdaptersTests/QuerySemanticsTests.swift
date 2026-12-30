import Foundation
import XCTest
@testable import An5Adapters

/// Runs the shared query contract in `test/fixtures/query-semantics.json` through the Swift
/// SQL builder and a real SQLite database.
///
/// The same fixture gates the TypeScript, Python, Go and Java builders, which is the point: a
/// where tree that means one thing in one client and another in the next is a bug in the
/// client, and only a shared fixture catches it.
final class QuerySemanticsTests: XCTestCase {

    private static let fixtureURL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()   // An5AdaptersTests
        .deletingLastPathComponent()   // Tests
        .deletingLastPathComponent()   // swift
        .deletingLastPathComponent()   // an5Adapters
        .appendingPathComponent("test/fixtures/query-semantics.json")

    func testSharedContract() throws {
        let data = try Data(contentsOf: Self.fixtureURL)
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try XCTUnwrap(fixture["rows"] as? [[String: Any]])
        let cases = try XCTUnwrap(fixture["cases"] as? [[String: Any]])

        let driver = try SQLiteDriver(path: ":memory:")
        let adapter = An5Adapter(driver: driver, connectionString: "sqlite::memory:")
        try adapter.execute(
            "CREATE TABLE users (id INTEGER, score INTEGER)"
        )
        for row in rows {
            try adapter.execute(
                "INSERT INTO users VALUES (?, ?)",
                [row["id"] as Any, row["score"] as Any]
            )
        }

        for testCase in cases {
            let name = testCase["name"] as? String ?? "<unnamed>"
            let filter = testCase["where"] as? [String: Any?] ?? [:]
            let expected = (testCase["ids"] as? [Int]) ?? []

            let clause = try SQLBuilder.buildWhere(filter, dialect: .sqlite)
            let legacyClause = SQLBuilder.whereClause(filter, dialect: .sqlite)
            XCTAssertEqual(clause.sql, legacyClause.sql, name)
            let sql = "SELECT id FROM users" + (clause.isEmpty ? "" : " WHERE \(clause.sql)") + " ORDER BY id"
            let found = try adapter.query(sql, clause.parameters.map { $0 as Any? })
            let actual = found.compactMap { ($0["id"] as? NSNumber)?.intValue }

            XCTAssertEqual(actual, expected, name)
        }
    }

    func testInAndNotInNullMembershipSafety() throws {
        let inClause = try SQLBuilder.buildWhere(
            ["tag": ["in": ["alpha", nil] as [Any?], "mode": "insensitive"]],
            dialect: .postgres
        )
        XCTAssertEqual(inClause.sql, #"(LOWER("tag") IN (LOWER(?)) OR "tag" IS NULL)"#)
        XCTAssertEqual(inClause.parameters.count, 1)

        let notInClause = try SQLBuilder.buildWhere(
            ["tag": ["notIn": ["alpha", nil] as [Any?]]],
            dialect: .postgres
        )
        XCTAssertEqual(notInClause.sql, #"("tag" NOT IN (?) AND "tag" IS NOT NULL)"#)
        XCTAssertEqual(notInClause.parameters.count, 1)

        let onlyNull = try SQLBuilder.buildWhere(
            ["tag": ["in": [nil] as [Any?]]],
            dialect: .postgres
        )
        XCTAssertEqual(onlyNull.sql, #""tag" IS NULL"#)
        XCTAssertTrue(onlyNull.parameters.isEmpty)

        let notNull = try SQLBuilder.buildWhere(
            ["tag": ["notIn": [nil] as [Any?]]],
            dialect: .postgres
        )
        XCTAssertEqual(notNull.sql, #""tag" IS NOT NULL"#)
        XCTAssertTrue(notNull.parameters.isEmpty)
    }

    func testLikeWildcardEscaping() throws {
        let pg = try SQLBuilder.buildWhere(
            ["code": ["contains": "100%_!x", "mode": "insensitive"]],
            dialect: .postgres
        )
        XCTAssertEqual(pg.sql, #""code" ILIKE ? ESCAPE '!'"#)
        XCTAssertEqual(pg.parameters.compactMap { if case .text(let s) = $0 { return s }; return nil }, ["%100!%!_!!x%"])

        let mssql = try SQLBuilder.buildWhere(
            ["code": ["startsWith": "[a_b]%"]],
            dialect: .mssql
        )
        XCTAssertEqual(mssql.sql, "[code] LIKE ? ESCAPE '!'")
        XCTAssertEqual(mssql.parameters.compactMap { if case .text(let s) = $0 { return s }; return nil }, ["![a!_b]!%%"])

        let plain = try SQLBuilder.buildWhere(
            ["code": ["endsWith": "plain"]],
            dialect: .sqlite
        )
        XCTAssertEqual(plain.sql, #""code" LIKE ?"#)
        XCTAssertEqual(plain.parameters.compactMap { if case .text(let s) = $0 { return s }; return nil }, ["%plain"])
    }

    func testSortOrderInputNullsPlacement() {
        let nullsLast: [String: Any?] = ["score": ["sort": "desc", "nulls": "last"]]
        XCTAssertEqual(SQLBuilder.orderBy(nullsLast, dialect: .postgres), #"ORDER BY "score" DESC NULLS LAST"#)
        XCTAssertEqual(SQLBuilder.orderBy(nullsLast, dialect: .sqlite), #"ORDER BY "score" DESC NULLS LAST"#)
        XCTAssertEqual(
            SQLBuilder.orderBy(nullsLast, dialect: .mssql),
            "ORDER BY CASE WHEN [score] IS NULL THEN 1 ELSE 0 END ASC, [score] DESC"
        )
        let nullsFirst: [String: Any?] = ["score": ["sort": "asc", "nulls": "first"]]
        XCTAssertEqual(
            SQLBuilder.orderBy(nullsFirst, dialect: .postgres),
            #"ORDER BY "score" ASC NULLS FIRST"#
        )
    }
}