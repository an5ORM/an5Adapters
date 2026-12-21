package an5.adapters.qdrant;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.util.List;

/** Qdrant wire contract: collection points with a {@code score} result. */
public final class QdrantVectorProvider implements WireProvider {

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        client.call("GET", "/healthz", null);
        return true;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"points\":[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) sb.append(',');
            VectorStoreProvider.VectorRecord r = vectors.get(i);
            sb.append("{\"id\":").append(VectorStoreProvider.quote(r.id))
              .append(",\"vector\":").append(VectorStoreProvider.vecJson(r.vector));
            String meta = VectorStoreProvider.metadataJson(r.metadata);
            if (meta != null) sb.append(",\"payload\":").append(meta);
            sb.append('}');
        }
        sb.append("]}");
        client.call("PUT", "/collections/" + VectorStoreProvider.enc(client.collection()) + "/points?wait=true", sb.toString());
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        return client.call("POST", "/collections/" + VectorStoreProvider.enc(client.collection()) + "/points/search",
                "{\"vector\":" + VectorStoreProvider.vecJson(vector) + ",\"limit\":" + k + ",\"with_payload\":true}");
    }

    @Override
    public int delete(VectorStoreProvider client, List<String> ids)
            throws IOException, InterruptedException {
        client.call("POST", "/collections/" + VectorStoreProvider.enc(client.collection()) + "/points/delete?wait=true",
                "{\"points\":" + VectorStoreProvider.jsonStringArray(ids) + "}");
        return ids.size();
    }
}
