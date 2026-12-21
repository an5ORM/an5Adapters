package an5.adapters.vector;

import java.io.IOException;
import java.util.List;

/**
 * Internal wire contract each vector database implements.
 *
 * <p>The public facade ({@link VectorStoreProvider}) owns connection parsing and
 * shared JSON helpers; a provider class owns one backend's endpoints. Keeping
 * the two apart is what lets every provider live in its own file.</p>
 */
public interface WireProvider {

    boolean health(VectorStoreProvider client) throws IOException, InterruptedException;

    int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException;

    String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException;

    int delete(VectorStoreProvider client, List<String> ids)
            throws IOException, InterruptedException;
}
