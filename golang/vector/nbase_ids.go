package vector

import (
	"encoding/json"
	"hash/fnv"
	"regexp"
	"strconv"
	"strings"
)

// NBase stores vectors under uint64 ids. AN5 ids are strings such as
// `User:42`, so non-numeric ids are folded onto a 64-bit FNV-1a hash of the
// logical id. The original id is kept in the vector metadata
// (`an5Id`/`an5Model`) and is what search hydration reads back.
//
// The hash is masked to 63 bits so it also fits a signed 64-bit integer in
// the other language ports, and every port hashes the same UTF-8 bytes.

var decimalIDPattern = regexp.MustCompile(`^[0-9]{1,20}$`)

// hashNBaseID returns the decimal string of the FNV-1a 64-bit hash of value,
// masked to 63 bits.
func hashNBaseID(value string) string {
	h := fnv.New64a()
	_, _ = h.Write([]byte(value)) // fnv hashes UTF-8 bytes
	return strconv.FormatUint(h.Sum64()&0x7fffffffffffffff, 10)
}

// toNBaseID maps an AN5 id onto the uint64 id space NBase requires.
// Non-negative decimal integers pass through; everything else is hashed.
func toNBaseID(id string) string {
	if decimalIDPattern.MatchString(id) {
		if n, err := strconv.ParseUint(id, 10, 64); err == nil {
			return strconv.FormatUint(n, 10)
		}
	}
	return hashNBaseID(id)
}

// resolveNBaseHit recovers the AN5 id a search hit was written with.
// It prefers the metadata an5 wrote, then falls back to a legacy `Model:id`
// string. A bare uint64 has no row behind it and maps to an empty string.
func resolveNBaseHit(id json.Number, metadata map[string]interface{}, idField, modelField string) string {
	raw := ""
	model := ""
	if metadata != nil {
		if v, ok := metadata[idField]; ok && v != nil {
			raw = stringifyNBaseID(v)
		}
		if v, ok := metadata[modelField]; ok && v != nil {
			model = stringifyNBaseID(v)
		}
	}
	if raw != "" {
		if model != "" {
			return model + ":" + raw
		}
		return raw
	}
	wire := id.String()
	if wire == "" || decimalIDPattern.MatchString(wire) {
		return ""
	}
	if i := strings.IndexByte(wire, ':'); i >= 0 {
		return wire[i+1:]
	}
	return wire
}

func stringifyNBaseID(v interface{}) string {
	switch value := v.(type) {
	case string:
		return value
	case json.Number:
		return value.String()
	case float64:
		return strconv.FormatFloat(value, 'f', -1, 64)
	default:
		return ""
	}
}
