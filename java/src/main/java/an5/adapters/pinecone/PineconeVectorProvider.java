package an5.adapters.pinecone;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.util.List;

/** Pinecone wire contract: /vectors endpoints and a {@code matches} result. */
public final class PineconeVectorProvider implements WireProvider {

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        client.call("POST", "/describe_index_stats", "{}");
        return true;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"vectors\":[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) sb.append(',');
            VectorStoreProvider.VectorRecord r = vectors.get(i);
            sb.append("{\"id\":").append(VectorStoreProvider.quote(r.id))
              .append(",\"values\":").append(VectorStoreProvider.vecJson(r.vector));
            String meta = VectorStoreProvider.metadataJson(r.metadata);
            if (meta != null) sb.append(",\"metadata\":").append(meta);
            sb.append('}');
        }
        sb.append(']');
        String ns = client.namespace();
        if (ns != null && !ns.isEmpty()) sb.append(",\"namespace\":").append(VectorStoreProvider.quote(ns));
        sb.append('}');
        client.call("POST", "/vectors/upsert", sb.toString());
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        String ns = client.namespace();
        return client.call("POST", "/query",
                "{\"vector\":" + VectorStoreProvider.vecJson(vector)
                        + ",\"topK\":" + k + ",\"includeMetadata\":true"
                        + (ns != null && !ns.isEmpty() ? ",\"namespace\":" + VectorStoreProvider.quote(ns) : "") + "}");
    }

    @Override
    public int delete(VectorStoreProvider client, List<String> ids)
            throws IOException, InterruptedException {
        String ns = client.namespace();
        client.call("POST", "/vectors/delete",
                "{\"ids\":" + VectorStoreProvider.jsonStringArray(ids)
                        + (ns != null && !ns.isEmpty() ? ",\"namespace\":" + VectorStoreProvider.quote(ns) : "") + "}");
        return ids.size();
    }
}
