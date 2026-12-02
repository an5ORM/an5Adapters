import Foundation

/// NBase connection defaults and id mapping.
enum NBaseVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:1307",
        collection: "an5"
    )
}

/// Maps AN5's string ids onto the unsigned 64-bit ids NBase stores.
///
/// NBase rejects an id that is not a `uint64`, so non-numeric ids such as
/// `User:42` are folded onto a 63-bit FNV-1a hash of the UTF-8 bytes of the
/// logical id. The same hash is used in every language port, and the original
/// id is kept in the vector metadata (`an5Id`/`an5Model`) for hydration.
public enum NBaseIds {
    private static let offsetBasis: UInt64 = 0xcbf2_9ce4_8422_2325
    private static let prime: UInt64 = 0x0000_0100_0000_01b3
    private static let int63Max: UInt64 = 0x7fff_ffff_ffff_ffff

    /// FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits.
    public static func hash(_ value: String) -> String {
        var h = offsetBasis
        for byte in value.utf8 {
            h ^= UInt64(byte)
            h = h &* prime
        }
        return String(h & int63Max)
    }

    /// Maps an AN5 id onto the `uint64` id space NBase requires.
    public static func id(_ id: String) -> String {
        let isDecimal = !id.isEmpty && id.count <= 20 && id.allSatisfy { $0 >= "0" && $0 <= "9" }
        if isDecimal, let number = UInt64(id) {
            return String(number)
        }
        return hash(id)
    }
}
