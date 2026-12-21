package an5.adapters.milvus;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.util.List;
import java.util.Map;

/** Milvus wire contract: v2 entity endpoints. */
public final class MilvusVectorProvider implements WireProvider {

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        String dbName = client.dbName();
        String res = client.call("POST", "/v2/vectordb/collections/list",
                dbName != null && !dbName.isEmpty() ? "{\"dbName\":" + VectorStoreProvider.quote(dbName) + "}" : "{}");
        VectorStoreProvider.checkMilvusCode(res, "/v2/vectordb/collections/list");
        return true;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"collectionName\":")
                .append(VectorStoreProvider.quote(client.collection())).append(",\"data\":[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) sb.append(',');
            VectorStoreProvider.VectorRecord r = vectors.get(i);
            sb.append("{\"id\":").append(VectorStoreProvider.quote(r.id))
              .append(",\"vector\":").append(VectorStoreProvider.vecJson(r.vector));
            if (r.metadata != null) {
                for (Map.Entry<String, Object> entry : r.metadata.entrySet()) {
                    String key = entry.getKey();
                    if ("id".equals(key) || "vector".equals(key)) continue;
                    sb.append(',').append(VectorStoreProvider.quote(key)).append(':')
                      .append(VectorStoreProvider.jsonValue(entry.getValue()));
                }
            }
            sb.append('}');
        }
        sb.append(']');
        String dbName = client.dbName();
        if (dbName != null && !dbName.isEmpty()) sb.append(",\"dbName\":").append(VectorStoreProvider.quote(dbName));
        sb.append('}');
        String res = client.call("POST", "/v2/vectordb/entities/upsert", sb.toString());
        VectorStoreProvider.checkMilvusCode(res, "/v2/vectordb/entities/upsert");
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        String dbName = client.dbName();
        String body = "{\"collectionName\":" + VectorStoreProvider.quote(client.collection())
                + ",\"data\":[" + VectorStoreProvider.vecJson(vector) + "]"
                + ",\"limit\":" + k + ",\"outputFields\":[\"*\"]"
                + (dbName != null && !dbName.isEmpty() ? ",\"dbName\":" + VectorStoreProvider.quote(dbName) : "")
                + "}";
        String res = client.call("POST", "/v2/vectordb/entities/search", body);
        VectorStoreProvider.checkMilvusCode(res, "/v2/vectordb/entities/search");
        return res;
    }

    @Override
    public int delete(VectorStoreProvider client, List<String> ids)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"collectionName\":")
                .append(VectorStoreProvider.quote(client.collection()))
                .append(",\"ids\":").append(VectorStoreProvider.jsonStringArray(ids));
        String dbName = client.dbName();
        if (dbName != null && !dbName.isEmpty()) sb.append(",\"dbName\":").append(VectorStoreProvider.quote(dbName));
        sb.append('}');
        String res = client.call("POST", "/v2/vectordb/entities/delete", sb.toString());
        VectorStoreProvider.checkMilvusCode(res, "/v2/vectordb/entities/delete");
        return ids.size();
    }
}
